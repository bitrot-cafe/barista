import { satisfies } from 'semver';
import { type PluginLoad, PluginStoppedError, runAs } from './guard.js';
import type { PluginMeta } from './plugin-meta.js';
import { disabledPlugins, type LoadedPlugin, plugins } from './registry.js';
import type { PluginFolder } from './repos.js';

/*
 * Plugins that use other plugins. A plugin (the dependent) names others in "barista.requires", by the id they
 * declare, with a version range; the provider offers functions (`exports`), called through `bot.plugin(id)`.
 *
 * - A dependent only runs while its providers do. It loads after them, and stops before them (loader.ts). Off
 *   for lack of one, it waits, and loads by itself once the provider runs. Waiting is worked out from what's
 *   running, never stored.
 * - Which plugin provides an id is settled once, when the dependent loads, and kept (load.uses): another plugin
 *   declaring the same id later can't take over a running dependent's calls.
 * - Not a security boundary: plugins share a process. This is about order and lifetime.
 */

/** The id a plugin declares, whatever id root runs it under: what `requires` names. */
export const declaredId = (meta: Pick<PluginMeta, 'id' | 'declaredId'>) => meta.declaredId ?? meta.id;

/** `economy` ^1.2, for messages. */
export const needText = (id: string, range: string) => `\`${id}\` \`${range}\``;

type Running = { meta: PluginMeta; load: PluginLoad };

/** Can dependents (still) use this load? Not once it, or the cascade ahead of its stop, has begun. */
export const available = (load: PluginLoad) => !load.leaving && !load.stopping && !load.closed;

/** The plugins a late load can use: running, with their setup done. */
export const providers = (): Running[] => plugins.filter((p) => p.load.ready && available(p.load));

/** Of the plugins declaring `id`, the one it means: the only one, else the one running under it. */
export function pick<T extends { meta: PluginMeta }>(id: string, among: T[]): T | 'none' | 'several' {
  const found = among.filter((p) => declaredId(p.meta) === id);
  if (found.length < 2) return found[0] ?? 'none';
  return found.find((p) => p.meta.id === id) ?? 'several';
}

/** The providers `meta` requires, out of `running`; or the ids it lacks. */
export function resolveRequires(meta: PluginMeta, running: Running[]) {
  const uses = new Map<string, PluginLoad>();
  const missing: string[] = [];
  for (const [id, range] of Object.entries(meta.requires ?? {})) {
    const p = pick(id, running);
    if (typeof p === 'string' || !satisfies(p.meta.version, range)) missing.push(id);
    else uses.set(id, p.load);
  }
  return { uses, missing };
}

/** The circle of requires `meta` is in (a → b → a), going by the enabled plugins; null if none. */
function circle(meta: PluginMeta): string[] | null {
  const metas = [...plugins, ...disabledPlugins].flatMap((p) => (p.meta ? [p.meta] : []));
  const start = declaredId(meta);
  const seen = new Set<string>();
  const walk = (at: PluginMeta, trail: string[]): string[] | null => {
    for (const id of Object.keys(at.requires ?? {})) {
      if (id === start) return [...trail, id];
      if (seen.has(id)) continue;
      seen.add(id);
      const next = metas.find((m) => declaredId(m) === id);
      const found = next && walk(next, [...trail, id]);
      if (found) return found;
    }
    return null;
  };
  return walk(meta, [start]);
}

/** Why `meta` waits, as things are now. */
export function waitingReason(meta: PluginMeta): string {
  const loop = circle(meta);
  if (loop) return `it needs itself in a circle: ${loop.map((id) => `\`${id}\``).join(' → ')}`;
  const why = Object.entries(meta.requires ?? {}).flatMap(([id, range]) => {
    const running = pick(id, plugins);
    if (running === 'several') {
      const paths = plugins.filter((p) => declaredId(p.meta) === id).map((p) => `\`${p.path}\``);
      return [`${needText(id, range)} (${paths.join(' and ')} both declare it, and neither runs under it)`];
    }
    if (running !== 'none') {
      if (!satisfies(running.meta.version, range)) return [`${needText(id, range)} (v${running.meta.version} is running)`];
      if (!available(running.load)) return [`${needText(id, range)} (being stopped)`];
      return running.load.ready ? [] : [`${needText(id, range)} (still starting)`];
    }
    const off = disabledPlugins.filter((d) => d.meta && declaredId(d.meta) === id);
    if (!off.length) return [`${needText(id, range)} (not enabled)`];
    return [`${needText(id, range)} (${off.some((d) => d.kind === 'stopped') ? 'stopped by an admin' : "it isn't loaded either"})`];
  });
  return why.length ? `waiting for ${why.join(', ')}` : 'what it needs is running now; start it again';
}

/** The running plugins that use `path` directly. */
export const usersOf = (path: string): LoadedPlugin[] => plugins.filter((p) => [...p.load.uses.values()].some((l) => l.path === path));

/** Every running plugin that stops when `path` does: its users, theirs, and so on. */
export function dependentsOf(path: string): LoadedPlugin[] {
  const found = new Set<LoadedPlugin>();
  const walk = (at: string) => {
    for (const p of usersOf(at)) {
      if (found.has(p)) continue;
      found.add(p);
      walk(p.path);
    }
  };
  walk(path);
  return [...found];
}

/** The running plugins in stop order: a plugin is in a later layer than everything that uses it. */
export function stopLayers(): LoadedPlugin[][] {
  const level = new Map<string, number>();
  // Ends because running plugins never form a circle (one never loads). A stop's cascade (loader.ts) relies on it too.
  const levelOf = (p: LoadedPlugin): number => {
    const known = level.get(p.path);
    if (known !== undefined) return known;
    const n = Math.max(0, ...usersOf(p.path).map((u) => levelOf(u) + 1));
    level.set(p.path, n);
    return n;
  };
  const layers: LoadedPlugin[][] = [];
  for (const p of plugins) (layers[levelOf(p)] ??= []).push(p);
  return layers;
}

/** For the prompt of a stop: what goes with it. Empty if nothing does. `label`: what to call a plugin. */
export function stopsToo(paths: string[], label: (path: string) => string): string[] {
  const also = [...new Set(paths.flatMap(dependentsOf))].filter((p) => !paths.includes(p.path)).map((p) => `\`${label(p.path)}\``);
  if (!also.length) return [];
  return ['', `⚠️ ${also.length > 1 ? 'These need it and stop' : 'This needs it and stops'} too, until it's back:`, ...also];
}

/** After a stop: the plugins that stopped with it but not cleanly. */
export const uncleanLines = (unclean: { path: string; problem: string }[] = [], label: (path: string) => string, prefix: string) =>
  unclean.length
    ? [
        '',
        '⚠️ Stopped with it, but not cleanly:',
        ...unclean.map((u) => `\`${label(u.path)}\`: ${u.problem}`),
        `They can't start again until the bot restarts: \`${prefix}root restart\``,
      ]
    : [];

/**
 * What enabling `folder` takes: the providers to bring up with it (each before what needs it), enabled or, if an
 * admin stopped them, started (`start`); and a note for each one that can't be, which leaves the plugin waiting.
 * Only plugins already on disk: a repo is never added.
 */
export function planProviders(folder: PluginFolder, folders: PluginFolder[], enabled: Set<string>, stopped: Set<string>) {
  const add: PluginFolder[] = [];
  const start = new Set<string>();
  const notes: string[] = [];
  const seen = new Set([folder.path]);
  const visit = (f: PluginFolder) => {
    for (const [id, range] of Object.entries(f.meta?.requires ?? {})) {
      const need = `\`${f.path}\` needs ${needText(id, range)}`;
      const all = folders.flatMap((p) => (p.meta && declaredId(p.meta) === id ? [{ ...p, meta: p.meta }] : []));
      const on = all.filter((p) => enabled.has(p.path));
      if (on.length) {
        const p = pick(id, on);
        if (typeof p === 'string') notes.push(`${need}: ${on.map((x) => `\`${x.path}\``).join(' and ')} both declare it`);
        else if (!satisfies(p.meta.version, range)) notes.push(`${need}: \`${p.path}\` is v${p.meta.version}`);
        else if (!seen.has(p.path)) {
          seen.add(p.path);
          visit(p); // it may be waiting itself
          if (!stopped.has(p.path)) continue;
          start.add(p.path);
          add.push(p);
        }
        continue;
      }
      const fits = all.filter((p) => satisfies(p.meta.version, range));
      const chosen = fits[0];
      if (!chosen) {
        notes.push(`${need}: ${all.length ? `only v${all.map((p) => p.meta.version).join(', v')} is here` : 'no plugin here provides it'}`);
        continue;
      }
      if (seen.has(chosen.path)) continue;
      if (fits.length > 1) {
        notes.push(`${need}: ${fits.map((x) => `\`${x.path}\``).join(' and ')} provide it; enable one of them`);
        continue;
      }
      const twin = [...folders.filter((p) => enabled.has(p.path)), ...add, folder].find((p) => p.id === chosen.id);
      if (twin) {
        notes.push(`${need}: \`${chosen.path}\` can't be enabled with it, \`${twin.path}\` has its id`);
        continue;
      }
      seen.add(chosen.path);
      visit(chosen);
      add.push(chosen);
    }
  };
  visit(folder);
  return { add, start, notes };
}

/**
 * The enabled plugins that an update leaves without a plugin they require: one line each. `after`: every plugin
 * as it will be. Ones that lack it already aren't repeated.
 */
export function brokenByUpdate(
  before: { path: string; meta?: PluginMeta }[],
  after: { path: string; meta?: PluginMeta }[],
  enabled: Set<string>,
): string[] {
  const lacks = (all: { path: string; meta?: PluginMeta }[], meta: PluginMeta | undefined, id: string, range: string) => {
    if (meta?.requires?.[id] === undefined) return null;
    const p = pick(
      id,
      all.flatMap((x) => (x.meta && enabled.has(x.path) ? [{ ...x, meta: x.meta }] : [])),
    );
    if (typeof p === 'string') return 'which nothing enabled provides';
    return satisfies(p.meta.version, range) ? null : `and \`${p.path}\` will be v${p.meta.version}`;
  };
  return after
    .filter((p) => enabled.has(p.path))
    .flatMap((p) =>
      Object.entries(p.meta?.requires ?? {}).flatMap(([id, range]) => {
        const why = lacks(after, p.meta, id, range);
        if (!why) return [];
        const was = before.find((b) => b.path === p.path)?.meta;
        const old = was?.requires?.[id];
        if (old !== undefined && lacks(before, was, id, old)) return [];
        return [`⚠️ \`${p.path}\` won't load after the update: it needs ${needText(id, range)}, ${why}.`];
      }),
    );
}

type Exports = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** Bytes (a Buffer) are let through unread: listing them would copy each one. */
const holdsFunction = (value: unknown) =>
  typeof value === 'function' ||
  (typeof value === 'object' && value !== null && !ArrayBuffer.isView(value) && Object.values(value).some((v) => typeof v === 'function'));

/** What's wrong with a plugin's `exports`, or null. */
export function badExports(exported: unknown): string | null {
  if (exported === undefined) return null;
  if (typeof exported !== 'object' || exported === null || Array.isArray(exported)) return '`exports` must map names to functions';
  // "then" would make the object a promise to whoever awaits it.
  const bad = Object.entries(exported).find(([name, fn]) => typeof fn !== 'function' || name === 'then');
  return bad
    ? `\`exports\` must map names to functions (${JSON.stringify(bad[0])} ${bad[0] === 'then' ? "can't be used" : "isn't one"})`
    : null;
}

/**
 * A provider's functions as `consumer` calls them. Each call runs as the provider (a crash is blamed on it) and
 * counts as its work (its soft stop waits for it). Always async. Refused once either side is over.
 */
export function exportsFor(provider: PluginLoad, consumer: PluginLoad, id: string): Exports {
  const api: Exports = {};
  for (const [name, fn] of Object.entries(provider.exports)) {
    api[name] = async (...args) => {
      if (consumer.closed) throw new PluginStoppedError(consumer);
      if (provider.closed || provider.finished) throw new PluginStoppedError(provider);
      // A function passed across would outlive its plugin's stop (deeper than this isn't checked).
      if (args.some((a) => typeof a === 'function')) throw new TypeError(`${id}.${name}: functions can't be passed between plugins`);
      const result = await provider.run(() => runAs(provider, async () => fn.apply(provider.exports, args as never[])));
      if (holdsFunction(result)) throw new TypeError(`${id}.${name} returned a function; plugins can only exchange data`);
      return result;
    };
  }
  return Object.freeze(api);
}
