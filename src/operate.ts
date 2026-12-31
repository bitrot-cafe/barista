import { recorder, whileTyping, who } from './admin-util.js';
import { card, type Line, sentence } from './card.js';
import { confirm } from './confirm.js';
import { type LateFailure, loadedBefore, loadLate, loadWaiting, STOPPED, timeouts, type Unloaded, unloadPlugin } from './loader.js';
import { coreSettings } from './core-settings.js';
import { createLogger } from './logger.js';
import type { Command, CommandContext } from './plugin.js';
import { entriesOf, labels, listTitle, STATES } from './plugin-list.js';
import { pluginMenu } from './plugin-menu.js';
import { plugins } from './registry.js';
import {
  enabledPaths,
  enabledPlugins,
  findPlugin,
  findPluginFolders,
  protectedIds,
  setStopped,
  stopAgain,
  stoppedPlugins,
  type PluginFolder,
} from './repos.js';
import { dependentsOf, stopsToo, uncleanLines } from './requires.js';
import { hasRole, type Who } from './roles.js';
import { definitionsOf } from './settings.js';
import { code } from './text.js';

/*
 * Plugin operations. Root decides what code may run (enable, disable, protect); admins operate it:
 * `!admin plugins` lists the enabled plugins, `start` loads one that isn't loaded, `stop` takes it out of the
 * running bot (soft stop, loader.ts) until it's started again. A protected plugin is root's to start, stop
 * and configure.
 */

const log = createLogger('admin');
const record = recorder('admin');

/**
 * Whether the caller may operate (start, stop, configure) a plugin id: anyone with the admin role, unless
 * root protected it. Returns the refusal, or null.
 */
export async function protectionRefusal(user: Who, id: string | undefined, what: string) {
  if (!id || !(await protectedIds()).has(id) || (await hasRole(user, 'root'))) return null;
  return `${code(id)} is protected: only bot root can ${what}`;
}

/**
 * Root-only settings (immunity: an admin can't change what's reserved for root), and every setting of a
 * plugin root protected. Throws a readable reason.
 */
export async function checkRootOnly(ctx: { user: Parameters<typeof hasRole>[0] }, scope: string, key: string) {
  if (definitionsOf(scope)[key]?.rootOnly && !(await hasRole(ctx.user, 'root'))) {
    throw new Error(`${code(`${scope}.${key}`)} can only be changed by bot root`);
  }
  const refusal = scope === 'core' ? null : await protectionRefusal(ctx.user, scope, 'change its settings');
  if (refusal) throw new Error(refusal);
}

/**
 * Why the caller may not stop `path`, for a protected plugin among the ones that would stop with it: stopping
 * what a protected plugin needs is stopping it. Null if they may.
 */
export async function dependentsRefusal(user: Who, path: string, what = 'stop what it needs') {
  for (const p of dependentsOf(path)) {
    const refusal = await protectionRefusal(user, p.meta.id, what);
    if (refusal) return refusal;
  }
  return null;
}

/** A plugin's id: from disk, or (package.json unreadable now) from the loaded plugin, so protection holds. */
const idOf = (folder: PluginFolder) => folder.id ?? plugins.find((p) => p.path === folder.path)?.meta.id;

/** The enabled plugin `query` names, or why not (a reply). */
async function enabledPlugin(ctx: CommandContext, query: string): Promise<PluginFolder | string> {
  let folder: PluginFolder;
  try {
    folder = await findPlugin(query, undefined, ctx.prefix, 'admin plugins');
  } catch (error) {
    return (error as Error).message;
  }
  if (!(await enabledPaths()).has(folder.path)) return `${code(folder.path)} isn't enabled; a bot root enables it`;
  return folder;
}

/** For `!admin plugins stpo x`: said, rather than showing the menu or list as if it worked. */
const typo = (prefix: string) => `\`${prefix}admin plugins start|stop <plugin>\` starts or stops one.`;

const list: Command = {
  name: 'list',
  description: 'Every plugin by state: running, waiting (and for what), failed (and why), stopped, then the available ones.',
  run: async (ctx) => {
    if (ctx.args.length) return ctx.usage(typo(ctx.prefix));
    const [folders, enabled, prot] = await Promise.all([findPluginFolders(), enabledPlugins(), protectedIds()]);
    const entries = entriesOf(folders, enabled, prot);
    const label = labels(folders);
    // One line per plugin, a blank line between sections (Fluxer packs dense blocks with no gap).
    const blocks = STATES.flatMap(({ key, title }) => {
      const here = entries.filter((e) => e.state === key);
      if (!here.length) return [];
      if (key !== 'available') return [`**${title}**\n${here.map((e) => e.text).join('\n')}`];
      const heading = `**${title}** (a bot root enables these)`;
      const shield = (path: string) => (prot.has(folders.find((f) => f.path === path)?.id ?? '') ? '🛡️ ' : '');
      return coreSettings.pluginsList() === 'brief'
        ? [`${heading}: ${here.map((e) => `${shield(e.path)}\`${label(e.path)}\``).join(', ')}`]
        : [`${heading}\n${here.map((e) => e.text).join('\n')}`];
    });
    return ctx.reply(
      card('plain', blocks.join('\n\n') || 'No plugins found.', {
        title: listTitle(entries),
        footer: `🛡️ protected: root only · ${ctx.prefix}admin plugins start|stop <plugin>`,
      }),
    );
  },
};

/** Load a plugin that's marked stopped, with `load`. On a clash it stays stopped: the next restart would refuse both sides of it. */
export async function loadStopped(path: string, load: () => Promise<LateFailure | null>) {
  await setStopped(path, null);
  const failed = await load();
  if (failed?.refused) await stopAgain(path);
  return failed;
}

const start: Command = {
  name: 'start',
  description: "Start an enabled plugin that isn't running (stopped, or not loaded earlier). Not for protected plugins (root only).",
  options: [{ name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' }],
  run: async (ctx) => {
    const found = await enabledPlugin(ctx, ctx.options.plugin as string);
    if (typeof found === 'string') return ctx.reply(card('bad', ["Can't start it", sentence(found)]));
    const { path } = found;
    const label = labels(await findPluginFolders());
    const name = `\`${label(path)}\``;
    const refusal = await protectionRefusal(ctx.user, idOf(found), 'start or stop it');
    if (refusal) return ctx.reply(card('bad', [`Can't start ${name}`, sentence(refusal)]));
    const stopped = (await stoppedPlugins()).get(path);
    const running = plugins.find((p) => p.path === path)?.load;
    if (running?.stopping || running?.leaving)
      return ctx.reply(card('bad', [`Can't start ${name} yet`, "It's being stopped. Start it again once that's done."]));
    if (plugins.some((p) => p.path === path)) {
      // Marked stopped while still loaded (its restart didn't happen): starting just clears the mark.
      if (stopped) {
        await setStopped(path, null);
        await record(ctx, 'plugin.start', path, { loaded: true });
        log.notice(`Plugin ${path} started by ${who(ctx)} (it was still running)`);
      }
      return ctx.reply(card('plain', `${name} is already running.`));
    }
    const load = () => loadLate(found, ctx.client);
    const failed = await whileTyping(ctx, () => (stopped ? loadStopped(path, load) : load()));
    if (failed?.refused && stopped) {
      return ctx.reply(
        card('bad', [`Not started: ${name}`, "It clashes with what's running, so it stays stopped.", sentence(failed.reason)]),
      );
    }
    await record(ctx, 'plugin.start', path, failed ? { loaded: false, reason: failed.reason } : { loaded: true });
    log.notice(`Plugin ${path} started by ${who(ctx)}${failed ? `, but it didn't load: ${failed.reason}` : ''}`);
    if (failed) {
      return ctx.reply(
        card('bad', [
          stopped ? `${name} isn't stopped anymore, but it ${didNotLoad(failed)}` : `${name} ${didNotLoad(failed)}`,
          sentence(failed.reason),
        ]),
      );
    }
    // Started again in this process: the module in memory ran, so edits to its code need a restart.
    const old = found.source === 'local' && loadedBefore(path, 2) && '*(Code changes since the bot started need a restart.)*';
    return ctx.reply(startedCard('Started', path, label, ctx.prefix, [old]));
  },
};

const stop: Command = {
  name: 'stop',
  description:
    'Stop a running plugin (in every guild) until someone starts it again. It gets 30s to finish what it is doing; --force cuts it off at once.',
  options: [
    { name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for it to finish (for a misbehaving plugin)" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const found = await enabledPlugin(ctx, ctx.options.plugin as string);
    if (typeof found === 'string') return ctx.reply(card('bad', ["Can't stop it", sentence(found)]));
    const { path } = found;
    const label = labels(await findPluginFolders());
    const name = `\`${label(path)}\``;
    const force = ctx.options.force === true;
    const refused = async () =>
      (await protectionRefusal(ctx.user, idOf(found), 'start or stop it')) ?? (await dependentsRefusal(ctx.user, path));
    const refusal = await refused();
    if (refusal) return ctx.reply(card('bad', [`Can't stop ${name}`, sentence(refusal)]));
    const loaded = plugins.some((p) => p.path === path);
    const already = (await stoppedPlugins()).has(path);
    // Only root gets here for a protected plugin; say so, so it's a conscious choice.
    const shield =
      found.id && (await protectedIds()).has(found.id)
        ? ['', '🛡️ **It is protected.**', "Once it's stopped, **only bot root can start it again**: admins can't."]
        : [];
    const startAgain = `\`${ctx.prefix}admin plugins start ${label(path)}\` starts it again.`;
    if (!loaded) {
      if (already) return ctx.reply(card('plain', `${name} is already stopped.`));
      // Nothing is running: it just won't load at the next start.
      await setStopped(path, who(ctx));
      await record(ctx, 'plugin.stop', path, { loaded: false });
      log.notice(`Plugin ${path} stopped by ${who(ctx)} (it wasn't running)`);
      return ctx.reply(card('ok', [`Stopped ${name}`, "It wasn't running, and won't load anymore.", startAgain, ...shield]));
    }
    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [
        `Stop ${name}?`,
        'It stops in every server until someone starts it again.',
        force && "**--force**: it's cut off at once, without finishing what it's doing.",
        ...stopsToo([path], label),
        ...shield,
      ]),
    );
    if (!ok) return prompt.edit(no());
    // Root may have protected it while the prompt waited.
    const late = await refused();
    if (late) return prompt.edit(card('bad', [`Not stopped: ${name}`, sentence(late)]));
    // The mark first: if the bot dies while it winds down, it comes back without it.
    if (!(await setStopped(path, who(ctx)))) return prompt.edit(card('plain', `${name} isn't enabled anymore.`));
    await record(ctx, 'plugin.stop', path, { loaded: true, ...(force ? { force } : {}) });
    log.notice(`Plugin ${path} stopped by ${who(ctx)}${force ? ' (--force)' : ''}`);
    if (!force) await prompt.edit(card('plain', [`Stopping ${name}…`, graceText()])).catch(() => {}); // it's marked: stop it regardless
    const { problem, unclean } = await unloadPlugin(path, { force, stoppedReason: STOPPED });
    await loadWaiting(ctx.client);
    return prompt.edit(stoppedCard('Stopped', name, { problem, unclean }, label, ctx.prefix, [startAgain]));
  },
};

export const graceText = (what = 'It gets') => `${what} up to ${timeouts.grace / 1000} seconds to finish.`;

/** After a name: that it isn't running, by whether something's wrong or it only waits. */
export const didNotLoad = (failed: LateFailure) => (failed.waits ? "can't load yet" : "didn't load");

type Label = (path: string) => string;

/** The reply after a plugin loaded (`what`: Started, Enabled, ...), with the dependents that came up with it. */
export function startedCard(what: string, path: string, label: Label, prefix: string, notes: Line[] = []) {
  const id = plugins.find((p) => p.path === path)?.meta.id;
  const also = dependentsOf(path).map((p) => `\`${label(p.path)}\``);
  return card('ok', [
    `${what} \`${label(path)}\``,
    id && `\`${prefix}help ${id}\` shows its commands.`,
    ...notes,
    ...(also.length ? ['', 'Dependent plugins also started:', ...also] : []),
  ]);
}

/** The reply after a stop (or disable): whether it ended cleanly, and what that means for starting it again. */
export function stoppedCard(
  what: string,
  name: string,
  { problem, unclean }: Omit<Unloaded, 'loaded'>,
  label: Label,
  prefix: string,
  after: Line[] = [],
) {
  return card(problem || unclean?.length ? 'bad' : 'ok', [
    ...(problem ? uncleanStop(what, name, problem, prefix) : [`${what} ${name}`, ...after]),
    ...uncleanLines(unclean, label, prefix),
  ]);
}

/** A plugin that stopped, but not cleanly. */
export const uncleanStop = (what: string, name: string, problem: string, prefix: string) => [
  `${what} ${name}, but not cleanly`,
  sentence(problem),
  `Its work may still be running, so it can't start again until the bot restarts: \`${prefix}root restart\``,
];

/** `!admin plugins`: the menu, the list, and start/stop. */
export const pluginsGroup: Command = {
  name: 'plugins',
  description: 'A menu of the plugins: pick one for its details, and to start or stop it.',
  run: (ctx) => (ctx.args.length ? ctx.usage(typo(ctx.prefix)) : pluginMenu(ctx)),
  subcommands: [list, start, stop],
};
