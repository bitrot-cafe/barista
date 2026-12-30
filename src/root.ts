import { EmbedBuilder } from '@fluxerjs/core';
import { recorder, sourceLabel, whileTyping, who, withEmbeds } from './admin-util.js';
import { CARD_MAX, card, joinLines, type Line, sentence, type Tone } from './card.js';
import { clip, code, fitLines, fitMessage, oneLine } from './text.js';
import { approveAndLoad, refusedNote } from './approvals.js';
import { forgetPlugin, loadLate, loadWaiting, unloadPlugin } from './loader.js';
import { confirm } from './confirm.js';
import { chunk, paginate } from './paginate.js';
import { approve, type DepsInfo, depsState, describeDeps, isApproved } from './deps.js';
import { didNotLoad, graceText, startedCard, stoppedCard } from './operate.js';
import { emojiOf, entriesOf, labels, listTitle, STATES, type StateKey, stateOf } from './plugin-list.js';
import { settingsChange } from './plugin-config.js';
import { describeFound, idCommand, idProblem } from './plugin-ids.js';
import { safeMode, safeModeReason } from './config.js';
import { coreSettings } from './core-settings.js';
import { usageLine, writeHelpPage } from './help.js';
import { restart } from './lifecycle.js';
import { createLogger, isDebug, setDebug } from './logger.js';
import { permissionLabel } from './permissions.js';
import type { Command, CommandContext } from './plugin.js';
import { disabledPlugins, leaves, plugins, type Module } from './registry.js';
import {
  abortAdd,
  applyUpdates,
  disablePlugin,
  enablePlugin,
  enabledPaths,
  enabledPlugins,
  findPlugin,
  findPluginFolders,
  finishAdd,
  idLabel,
  pluginIds,
  setPluginId,
  listRepos,
  pluginChanges,
  previewUpdates,
  protectedIds,
  removeRepo,
  repoRows,
  setProtected,
  setStopped,
  stoppedPlugins,
  startAdd,
  type PendingUpdate,
  type PluginAt,
  type PluginFolder,
} from './repos.js';
import { brokenByUpdate, needText, planProviders, stopsToo, declaredId, usersOf } from './requires.js';
import { countsFor } from './rules.js';
import { describeScope, resolve, scopes, setSetting } from './settings.js';
import { refreshStatus } from './status.js';
import { build } from './build.js';
import { API_VERSION, checkApiVersion, checkFluxerRange } from './version.js';

/*
 * !root: things that change the bot itself (its code, its process, its debug mode). Root only, inherited
 * from the group. Plugin commands that require the root role are mounted here too.
 */

const log = createLogger('root');
const record = recorder('root');

/** Why this version of a plugin won't load here, or null. */
function incompatible({ api, fluxer, problem }: Pick<PluginAt, 'api' | 'fluxer' | 'problem'>) {
  if (problem) return `${clip(oneLine(problem), 200)}: **can't be enabled**`;
  const checks = [checkApiVersion(api), checkFluxerRange(fluxer)];
  const bad = checks.find((c) => c.status === 'incompatible') as { reason: string } | undefined;
  return bad ? `${bad.reason}: **won't load**` : null;
}

/** One line per plugin with its version and compatibility, for the add/enable prompts. By path: where its code is from. */
function compatList(found: PluginAt[]) {
  if (!found.length) return '**No plugins**';
  return found
    .map((p) => {
      const why = incompatible(p);
      const version = p.meta ? ` · v${p.meta.version}` : '';
      return `• \`${p.path}\`${version} · ${why ? `⛔ ${why}` : `✅ API ${p.api} · fluxer.js ${code(p.fluxer ?? '')}`}`;
    })
    .join('\n');
}

/** "✅ Plugin: 0.4 | Bot: 0.4"; a version that doesn't match the bot's is bold (⚠️ an older minor, loads; ❌ won't). */
function apiLine(api?: string) {
  const status = checkApiVersion(api).status;
  const icon = status === 'incompatible' ? '❌' : api === API_VERSION ? '✅' : '⚠️';
  return `${icon} Plugin: ${api === API_VERSION ? api : `**${api ?? 'not declared'}**`} | Bot: ${API_VERSION}`;
}

/** "✅ Plugin: `3` | Bot: 3.5.0"; ❌ when the bot's fluxer.js is outside the plugin's range. */
function fluxerLine(range?: string) {
  const ok = checkFluxerRange(range).status === 'ok';
  return `${ok ? '✅' : '❌'} Plugin: ${range ? `\`${range}\`` : '**not declared**'} | Bot: ${build.fluxer}`;
}

const compatOf = (f: PluginFolder): PluginAt => ({
  path: f.path,
  api: f.meta?.api,
  fluxer: f.meta?.fluxer,
  problem: f.problem,
  meta: f.meta,
});

/** ✅ never approves a list that was cut. */
const TOO_MUCH = 'What it asks you to approve is too much to show in one prompt.';
const LIST_PAGE_SIZE = 10;

const pluginsList: Command = {
  name: 'list',
  description: 'Every plugin the bot can see, by state: running, waiting (and for what), failed (and why), stopped, available.',
  usage: `[${STATES.map((s) => s.key).join(' | ')}] [page]`,
  run: async (ctx) => {
    let only: StateKey | undefined;
    let start = 0;
    for (const arg of ctx.args.map((a) => a.toLowerCase())) {
      const state = STATES.find((s) => s.key === arg);
      if (state) only = state.key;
      else if (/^\d+$/.test(arg) && Number(arg) > 0) start = Number(arg) - 1;
      else return ctx.usage();
    }
    const entries = entriesOf(...(await Promise.all([findPluginFolders(), enabledPlugins(), protectedIds()])), { full: true });
    const shown = entries.filter((e) => !only || e.state === only);
    const pages = chunk(shown, LIST_PAGE_SIZE);

    const render = (page: number, reactions: boolean) => {
      const text: Line[] = [];
      if (safeMode)
        text.push(
          `**Safe mode** (${safeModeReason}): nothing loads until ${safeModeReason === 'BARISTA_SAFE_MODE=true' ? 'the bot restarts without it' : 'the next restart'}.`,
        );
      // A section's heading on every page it appears on.
      for (const s of STATES) {
        const lines = (pages[page] ?? []).filter((e) => e.state === s.key).map((e) => e.text);
        if (lines.length) text.push('', `**${s.title}** (${entries.filter((e) => e.state === s.key).length})`, ...lines);
      }
      if (!shown.length) text.push('', only ? `Nothing ${only}.` : 'No plugins found.');
      const paging =
        pages.length < 2
          ? ''
          : reactions
            ? `\n⬅️ previous · ➡️ next (page ${page + 1}/${pages.length})`
            : `\npage ${page + 1}/${pages.length} · ${ctx.prefix}root plugins list ${only ? `${only} ` : ''}<page>`;
      return card('plain', text, {
        title: listTitle(entries),
        footer: `🛡️ protected: root only · ${ctx.prefix}root plugins info <plugin>${paging}`,
      }).embeds[0]!;
    };
    return paginate(ctx, pages.length, render, { start });
  },
};

const pluginsInfo: Command = {
  name: 'info',
  description: 'Details for one plugin (by path, id or folder name).',
  usage: '<plugin>',
  run: async (ctx) => {
    const [query] = ctx.args;
    if (!query) return ctx.usage();
    let folder: PluginFolder;
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return ctx.reply(card('bad', ["Can't show it", sentence((error as Error).message)]));
    }
    const loaded = plugins.find((p) => p.path === folder.path);
    const meta = folder.meta;
    const repo = folder.repo ? (await repoRows()).find((r) => r.name === folder.repo) : undefined;
    const from = repo
      ? `[${repo.name}](${repo.url})${repo.ref ? ` (${repo.ref})` : ''} at \`${repo.commit.slice(0, 7)}\``
      : folder.source === 'builtin'
        ? 'built in'
        : 'local folder';
    const isProtected = !!folder.id && (await protectedIds()).has(folder.id);
    const { state, note } = stateOf(folder.path, await enabledPlugins(), true);
    const label = labels(await findPluginFolders());
    const embed = new EmbedBuilder()
      .setTitle(folder.title ?? folder.path)
      .setDescription(clip(meta?.description ?? folder.problem ?? '', 1000) || null)
      .addFields(
        { name: 'Path', value: `\`${folder.path}\``, inline: true },
        { name: 'Id', value: idLabel(folder), inline: true },
        {
          name: 'State',
          value: clip(`${emojiOf(state)} ${state}${note ? ` · ${note}` : ''}${isProtected ? ' · 🛡️ protected' : ''}`, 1024),
          inline: true,
        },
        ...(meta
          ? [
              { name: 'Version', value: `v${meta.version}`, inline: true },
              { name: 'Author', value: meta.author ?? '—', inline: true },
              { name: 'API', value: apiLine(meta.api), inline: true },
              { name: 'fluxer.js', value: fluxerLine(meta.fluxer), inline: true },
            ]
          : []),
        { name: 'From', value: meta?.repository && !repo ? `${from} · ${meta.repository}` : from },
      );
    if (meta?.config && Object.keys(meta.config).length) {
      // Settings are declared when a plugin loads, so only a loaded one has values (and an `admin config`
      // scope). For any other, list what it declares: another plugin may hold the same id.
      // Declared also for a plugin blocked by a missing setting (so it can be set).
      const value =
        loaded || scopes().includes(meta.id)
          ? `${describeScope(meta.id)
              .map((s) => `${s.missing ? '⚠️ ' : ''}\`${s.key}\` ${s.display === undefined ? '— ' : ''}(${sourceLabel(s)})`)
              .join('\n')}\n\`${ctx.prefix}admin config ${meta.id}\` for details`
          : `${Object.keys(meta.config)
              .map((k) => `\`${k}\``)
              .join(', ')}\n(set once it's loaded)`;
      embed.addFields({ name: 'Settings', value: fitLines(value, 1024) });
    }
    if (meta?.hasDependencies) {
      const deps = await depsState(folder);
      const value =
        deps.state === 'problem'
          ? `⛔ ${deps.problem}`
          : deps.state === 'none'
            ? '—'
            : `${deps.info.direct.map((d) => `\`${d.name}@${d.version}\``).join(', ')} (${deps.info.total} packages) · ` +
              { ready: '✅ approved, installed', install: '✅ approved, installed at the next load', approve: '⏳ not approved' }[
                deps.state
              ] +
              (deps.info.allowed.length ? ` · install scripts run for ${deps.info.allowed.join(', ')}` : '');
      embed.addFields({ name: 'Dependencies', value: clip(value, 1024) });
    }
    if (meta?.requires)
      embed.addFields({
        name: 'Needs',
        value: Object.entries(meta.requires)
          .map(([id, range]) => {
            const by = loaded?.load.uses.get(id);
            return `${needText(id, range)}${by ? ` · \`${by.path}\`` : ''}`;
          })
          .join('\n'),
      });
    // Running plugins that use it, and enabled ones that name it but wait.
    const users = [
      ...usersOf(folder.path).map((p) => `\`${label(p.path)}\``),
      ...disabledPlugins
        .filter((d) => d.kind === 'requires' && meta && Object.hasOwn(d.meta?.requires ?? {}, declaredId(meta)))
        .map((d) => `\`${label(d.path)}\` (waiting)`),
    ];
    const guildsOff = meta ? countsFor(meta.id).off : 0;
    if (guildsOff) embed.addFields({ name: 'Off in', value: `${guildsOff} server(s), by their own choice` });
    if (users.length) embed.addFields({ name: 'Needed by', value: clip(users.join(', '), 1024) });
    if (loaded) {
      const all = loaded.commands.flatMap(leaves);
      const perms = [...new Set(all.flatMap((c) => c.botPermissions ?? []))];
      embed.addFields(
        { name: 'Commands', value: fitLines(all.map((c) => `\`${usageLine(c, ctx.prefix)}\` — ${c.description}`).join('\n') || '—', 1024) },
        { name: 'Bot permissions', value: perms.length ? perms.map(permissionLabel).join(', ') : '—' },
      );
    }
    return ctx.reply({ embeds: [embed] });
  },
};

// ---- Plugin repos ---------------------------------------------------------------------------------

const repos: Command = {
  name: 'repos',
  description: 'Plugin repos the bot manages.',
  run: async (ctx) => {
    const [list, folders, enabled, prot] = await Promise.all([listRepos(), findPluginFolders(), enabledPlugins(), protectedIds()]);
    if (!list.length)
      return ctx.reply(card('plain', ['No plugin repos', `Add one with \`${ctx.prefix}root plugins add <https-url> [ref]\`.`]));
    const entries = entriesOf(folders, enabled, prot, { full: true });
    const text = list.flatMap((r) => {
      const here = entries.filter((e) => r.plugins.some((p) => p.path === e.path)).map((e) => e.text);
      const head = `**${r.name}** · ${r.head ? `\`${r.head}\`` : 'missing'}${r.ref ? ` (${r.ref})` : ''}`;
      return ['', head, r.url, ...(here.length ? here : ['no plugins'])];
    });
    return ctx.reply(card('plain', text, { title: `Plugin repos: ${list.length}`, footer: `${ctx.prefix}root plugins enable <plugin>` }));
  },
};

const add: Command = {
  name: 'add',
  description: 'Clone a plugin repo (any HTTPS git URL) and list its plugins. Enables nothing: plugins are opt-in.',
  usage: '<https-url> [branch|tag] [--name folder]',
  options: [
    { name: 'url', type: 'string', description: 'The HTTPS git URL' },
    { name: 'ref', type: 'string', required: false, description: 'A branch or tag (default: the default branch)' },
    {
      name: 'name',
      type: 'string',
      required: false,
      description: 'The folder name, instead of the one made from the URL (host-owner-repo)',
    },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const { url, ref, name } = ctx.options as { url: string; ref?: string; name?: string };
    let added: Awaited<ReturnType<typeof startAdd>>;
    try {
      added = await whileTyping(ctx, () => startAdd(url, ref, name)); // it's cloned: that can take a while
    } catch (error) {
      return ctx.reply(card('bad', ["Couldn't add it", sentence((error as Error).message)]));
    }
    const { row, plugins: found, summary } = added;
    const list = compatList(found.map(compatOf));
    const { ok, no, prompt } = await confirm(
      ctx,
      card(
        'ask',
        fitMessage(
          `Add **${row.name}**?\nAt ${code(summary, 100)}\n\nIts plugins:\n${list}`,
          `\n\nAdding it **enables nothing**: you then enable plugins one by one.`,
          CARD_MAX,
        ),
      ),
    );
    if (!ok) {
      await abortAdd(row.name);
      return prompt.edit(no(`Removed the clone of **${row.name}**.`));
    }
    await finishAdd(row, who(ctx));
    log.notice(`Plugin repo ${row.name} added by ${who(ctx)}`, { url: row.url, ref: row.ref, commit: row.commit });
    await record(ctx, 'repo.add', row.name, { url: row.url, ref: row.ref, commit: row.commit });
    await prompt.edit(
      card('ok', [`Added **${row.name}**`, `\`${ctx.prefix}root plugins enable <plugin>\` enables one.`, '', 'Its plugins:', list]),
    );
  },
};

/**
 * Bring up a plugin another one requires, as part of enabling that one (root said yes to both): enable it, or
 * (`start`) start one an admin stopped. Returns why it isn't running, or null. `stop`: it clashes or can't be
 * enabled, so the other one shouldn't be either.
 */
async function bringUp(
  ctx: CommandContext,
  { folder, info, start }: { folder: PluginFolder; info: DepsInfo | null; start: boolean },
): Promise<{ reason: string; stop?: true } | null> {
  if (start) {
    const by = (await stoppedPlugins()).get(folder.path)?.by;
    if (plugins.some((p) => p.path === folder.path)) return null; // started while the prompt waited
    await setStopped(folder.path, null);
    const failed = info ? await approveAndLoad(folder, info, ctx.user, ctx.client) : await loadLate(folder, ctx.client);
    if (failed?.refused) {
      await setStopped(folder.path, by ?? who(ctx)); // as in start: a clash leaves it stopped
      return { reason: failed.reason, stop: true };
    }
    log.notice(`Plugin ${folder.path} started by ${who(ctx)}, for one that needs it`);
    await record(ctx, 'plugin.start', folder.path, failed ? { loaded: false, reason: failed.reason } : { loaded: true });
    return failed && { reason: failed.reason };
  }
  try {
    await enablePlugin(folder, who(ctx));
  } catch (error) {
    return { reason: (error as Error).message, stop: true };
  }
  log.notice(`Plugin ${folder.path} enabled by ${who(ctx)}, for one that needs it`);
  await record(ctx, 'plugin.enable', folder.path);
  const failed = info ? await approveAndLoad(folder, info, ctx.user, ctx.client) : await loadLate(folder, ctx.client);
  if (!failed?.refused) return failed && { reason: failed.reason };
  // A clash: undone, as in enable.
  await disablePlugin(folder.path).catch(() => {});
  await record(ctx, 'plugin.disable', folder.path, { reason: failed.reason });
  return { reason: failed.reason, stop: true };
}

const enable: Command = {
  name: 'enable',
  description:
    'Opt a plugin in (builtin, local or from a repo), approving its dependencies, and load it now. --id: run it under another id than it declares.',
  options: [
    { name: 'plugin', type: 'string', description: `The plugin (id, folder name or path; see root plugins list)` },
    { name: 'id', type: 'string', required: false, description: 'Run it under this id instead of the one it declares' },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const query = ctx.options.plugin as string;
    let folder: PluginFolder;
    const cant = (...why: Line[]) => ctx.reply(card('bad', why));
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return cant("Can't enable it", sentence((error as Error).message));
    }
    const folders = await findPluginFolders();
    const label = labels(folders);
    const name = `\`${label(folder.path)}\``;
    if ((await enabledPaths()).has(folder.path)) return ctx.reply(card('plain', `${name} is already enabled.`));
    // The id it runs under: --id, else one root set earlier (kept across disable), else the declared one.
    const declared = folder.meta?.declaredId ?? folder.id;
    const wanted = ctx.options.id as string | undefined;
    if (wanted && wanted !== folder.id) {
      const problem = await idProblem(folder.path, wanted, folders);
      if (problem) return cant(`Can't enable ${name} under that id`, sentence(problem));
    } else if (folder.id) {
      // Its id is another enabled plugin's: say how to enable it anyway.
      const enabledNow = await enabledPaths();
      const twin = folders.find((f) => f.path !== folder.path && f.id === folder.id && enabledNow.has(f.path));
      if (twin)
        return cant(
          `Can't enable ${name}`,
          `Its id ${code(folder.id)} is already used by ${code(twin.path)}. Enable it under another one:`,
          `\`${ctx.prefix}root plugins enable ${folder.path} --id <new-id>\``,
        );
    }
    const idNote =
      wanted && wanted !== folder.id
        ? ['', `Id: ${code(wanted)} (it declares ${code(declared ?? '?')})`, ...(await describeFound(wanted))]
        : folder.meta?.declaredId
          ? ['', `Id in use: ${idLabel(folder)}, set earlier`, `\`${ctx.prefix}root plugins id ${folder.path} --declared\` goes back.`]
          : [];
    const deps = await depsState(folder);
    if (deps.state === 'problem') return cant(`Can't enable ${name}`, sentence(deps.problem));
    const toApprove = deps.state === 'approve' ? deps.info : null;
    // The plugins it requires that aren't enabled yet, or were stopped: offered in the same prompt, each named.
    const plan = planProviders(folder, folders, await enabledPaths(), new Set((await stoppedPlugins()).keys()));
    const providers: { folder: PluginFolder; info: DepsInfo | null; start: boolean }[] = [];
    for (const p of plan.add) {
      const state = await depsState(p);
      if (state.state === 'problem') return cant(`Can't enable ${name}`, `It needs \`${label(p.path)}\`, and ${state.problem}.`);
      providers.push({ folder: p, info: state.state === 'approve' ? state.info : null, start: plan.start.has(p.path) });
    }
    const approvals = [...providers, { folder, info: toApprove }].flatMap((p) => (p.info ? [describeDeps(p.folder.path, p.info)] : []));
    const need = (start: boolean) => {
      const list = providers.filter((p) => p.start === start).map((p) => `**\`${label(p.folder.path)}\`**`);
      if (!list.length) return [];
      const them = list.length > 1 ? 'those' : 'that';
      return ['', `It needs ${list.join(', ')}${start ? ', now stopped' : ''}`, `✅ ${start ? 'starts' : 'enables'} ${them} too.`];
    };
    const text = joinLines([
      `Enable ${name}?`,
      compatList([compatOf(folder), ...providers.map((p) => compatOf(p.folder))]),
      ...need(false),
      ...need(true),
      ...(plan.notes.length ? ['', "⚠️ It will wait, and can't load yet:", ...plan.notes.map((n) => `• ${n}`)] : []),
      ...idNote,
      ...approvals.flatMap((a) => ['', a]),
      approvals.length > 0 && '✅ also approves these dependencies.',
      '',
      `⚠️ Plugins run with the bot's token and data. Only enable code you trust.`,
    ]);
    // Everything ✅ agrees to has to be readable: too much for one message is done in steps.
    if (text.length > CARD_MAX && !providers.length) return cant(`Can't enable ${name}`, TOO_MUCH);
    if (text.length > CARD_MAX)
      return cant(
        `Can't enable ${name} in one go`,
        "It needs plugins that aren't running, and they don't fit in one prompt. Enable or start them first, in this order:",
        ...providers.map((p) => `• \`${label(p.folder.path)}\`${p.start ? ' (stopped)' : ''}`),
      );
    const { ok, no, prompt } = await confirm(ctx, card('ask', text));
    if (!ok) return prompt.edit(no());
    const withIt: string[] = [];
    for (const p of providers) {
      const other = `\`${label(p.folder.path)}\``;
      await prompt.edit(card('plain', `${p.start ? 'Starting' : 'Enabling'} ${other} first…`)).catch(() => {});
      const problem = await bringUp(ctx, p);
      if (problem?.stop)
        return prompt.edit(
          card('bad', [`Not enabled: ${name}`, `It needs ${other}, which can't come up:`, sentence(problem.reason), '', ...withIt]),
        );
      withIt.push(
        `${other} is ${p.start ? 'started' : 'enabled'} too${problem ? `, but isn't running: ${sentence(problem.reason)}` : '.'}`,
      );
    }
    // The id first, so it loads under it. Undone below if the enable doesn't stick.
    const before = (await pluginIds()).get(folder.path);
    if (wanted && wanted !== folder.id) {
      const late = await idProblem(folder.path, wanted, await findPluginFolders());
      if (late) return prompt.edit(card('bad', [`Not enabled: ${name}`, sentence(late), '', ...withIt]));
      await setPluginId(folder.path, wanted === declared ? null : wanted, who(ctx));
      await record(ctx, 'plugin.id', folder.path, { from: folder.id, to: wanted });
      folder = await findPlugin(folder.path, undefined, ctx.prefix);
    }
    const undoId = async () => {
      if (wanted && wanted !== before) await setPluginId(folder.path, before ?? null, who(ctx)).catch(() => {});
    };
    try {
      await enablePlugin(folder, who(ctx));
    } catch (error) {
      await undoId();
      return prompt.edit(card('bad', [`Couldn't enable ${name}`, sentence((error as Error).message), '', ...withIt]));
    }
    log.notice(`Plugin ${folder.path} enabled by ${who(ctx)}${folder.meta?.declaredId ? ` (id ${folder.id})` : ''}`);
    await record(ctx, 'plugin.enable', folder.path);
    await prompt
      .edit(card('plain', deps.state === 'none' ? `Loading ${name}…` : `Installing the dependencies of ${name}…`))
      .catch(() => {});
    // Loaded now: loading late is safe (only unloading needs a restart).
    const failed = toApprove ? await approveAndLoad(folder, toApprove, ctx.user, ctx.client) : await loadLate(folder, ctx.client);
    if (failed?.refused) {
      // It can't coexist with what's loaded. Left enabled, the next restart would disable both sides of
      // the clash; undo the enable instead.
      await disablePlugin(folder.path).catch(() => {});
      await undoId();
      log.notice(`Plugin ${folder.path} not enabled after all: ${failed.reason}`);
      await record(ctx, 'plugin.disable', folder.path, { reason: failed.reason });
      return prompt.edit(card('bad', [`Not enabled: ${name}`, sentence(failed.reason), '', ...withIt]));
    }
    // Labelled again: it may run under another id now.
    const after = labels(await findPluginFolders());
    await prompt.edit(
      failed
        ? card('bad', [`Enabled \`${after(folder.path)}\`, but it ${didNotLoad(failed)}`, sentence(failed.reason), '', ...withIt])
        : startedCard('Enabled and loaded', folder.path, after, ctx.prefix, withIt.length ? ['', ...withIt] : []),
    );
  },
};

const approveCmd: Command = {
  name: 'approve',
  description: "Approve an enabled plugin's dependencies (when it's waiting for that), install them, and load it.",
  usage: '<plugin>',
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const [query] = ctx.args;
    if (!query) return ctx.usage();
    let folder: PluginFolder;
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return ctx.reply(card('bad', ["Can't approve it", sentence((error as Error).message)]));
    }
    const label = labels(await findPluginFolders());
    const name = `\`${label(folder.path)}\``;
    if (!(await enabledPaths()).has(folder.path))
      return ctx.reply(
        card('bad', [`${name} isn't enabled`, `\`${ctx.prefix}root plugins enable ${label(folder.path)}\` enables it, and asks this too.`]),
      );
    const deps = await depsState(folder);
    if (deps.state === 'problem') return ctx.reply(card('bad', [`${name} can't be installed`, sentence(deps.problem)]));
    if (deps.state !== 'approve') return ctx.reply(card('plain', `${name} has nothing waiting for approval.`));
    // Stopped by an admin: approve only; it installs and loads when it's started.
    const stopped = (await stoppedPlugins()).has(folder.path);
    const text = joinLines([
      `Approve the dependencies of ${name}?`,
      stopped ? "It's stopped, so it loads when it's started." : '✅ installs them and loads it.',
      '',
      describeDeps(folder.path, deps.info),
    ]);
    if (text.length > CARD_MAX) return ctx.reply(card('bad', [`Can't approve ${name}`, TOO_MUCH]));
    const { ok, no, prompt } = await confirm(ctx, card('ask', text));
    if (!ok) return prompt.edit(no());
    if (stopped) {
      await approve(folder.path, deps.info.lockHash, who(ctx));
      await record(ctx, 'plugin.approve', folder.path, {
        lockHash: deps.info.lockHash,
        packages: deps.info.total,
        scripts: deps.info.allowed,
      });
      log.notice(`Dependencies of ${folder.path} approved by ${who(ctx)} (stopped, not loaded)`);
      return prompt.edit(
        card('ok', [
          `Approved the dependencies of ${name}`,
          `It's stopped: \`${ctx.prefix}admin plugins start ${label(folder.path)}\` loads it.`,
        ]),
      );
    }
    await prompt.edit(card('plain', `Installing the dependencies of ${name}…`)).catch(() => {});
    const failed = await approveAndLoad(folder, deps.info, ctx.user, ctx.client);
    await prompt.edit(
      failed
        ? card('bad', [`Approved, but ${name} ${didNotLoad(failed)}`, sentence(failed.reason), refusedNote(failed)])
        : startedCard('Approved and loaded', folder.path, label, ctx.prefix),
    );
  },
};

const disable: Command = {
  name: 'disable',
  description:
    'Opt a plugin out (it stays available, its data is kept). A running one gets 30s to finish what it is doing; --force cuts it off at once.',
  options: [
    { name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for it to finish (for a misbehaving plugin)" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const query = ctx.options.plugin as string;
    const force = ctx.options.force === true;
    // By path even when it's gone from disk (an enabled plugin whose folder was deleted).
    const enabled = await enabledPaths();
    let path = enabled.has(query) ? query : undefined;
    let id: string | undefined;
    if (!path) {
      try {
        ({ path, id } = await findPlugin(query, undefined, ctx.prefix));
      } catch (error) {
        return ctx.reply(card('bad', ["Can't disable it", sentence((error as Error).message)]));
      }
    }
    const label = labels(await findPluginFolders());
    const name = code(label(path));
    if (!enabled.has(path)) return ctx.reply(card('plain', `${name} isn't enabled.`));
    const loaded = plugins.find((p) => p.path === path);
    id ??= loaded?.meta.id;
    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [
        `Disable ${name}?`,
        'Its data is kept.',
        loaded && `It stops in every server${force ? ' at once (**--force**).' : `. ${graceText()}`}`,
        ...stopsToo([path], label),
      ]),
    );
    if (!ok) return prompt.edit(no());
    // The database first: if the bot dies while it winds down, it comes back without it.
    try {
      if (!(await disablePlugin(path))) return prompt.edit(card('plain', `${name} isn't enabled anymore.`));
    } catch (error) {
      return prompt.edit(card('bad', [`Couldn't disable ${name}`, sentence((error as Error).message)]));
    }
    log.notice(`Plugin ${path} disabled by ${who(ctx)}${force ? ' (--force)' : ''}`);
    await record(ctx, 'plugin.disable', path, force ? { force } : undefined);
    if (loaded && !force) await prompt.edit(card('plain', [`Disabling ${name}…`, graceText()])).catch(() => {});
    const { problem, unclean } = await unloadPlugin(path, { force });
    forgetPlugin(path, id);
    await loadWaiting(ctx.client);
    await prompt.edit(stoppedCard('Disabled', name, { problem, unclean }, label, ctx.prefix));
  },
};

/** protect / unprotect: one command each, the same lookup. */
function protection(on: boolean): Command {
  return {
    name: on ? 'protect' : 'unprotect',
    description: on
      ? 'Make a plugin root-only to start, stop and configure (by its id: it stays protected across disable, enable and re-adds).'
      : 'Let admins start, stop and configure a protected plugin again.',
    options: [{ name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' }],
    run: async (ctx) => {
      const query = ctx.options.plugin as string;
      const ids = await protectedIds();
      let id: string | undefined;
      // Unprotect also takes a protected id with no plugin folder (removed from disk, repo gone).
      if (!on && ids.has(query)) id = query;
      else {
        try {
          id = (await findPlugin(query, undefined, ctx.prefix)).id;
        } catch (error) {
          return ctx.reply(card('bad', [`Can't ${on ? 'protect' : 'unprotect'} it`, sentence((error as Error).message)]));
        }
        if (!id)
          return ctx.reply(card('bad', [`Can't ${on ? 'protect' : 'unprotect'} it`, "Its package.json can't be read, so it has no id."]));
      }
      if (!(await setProtected(id, on ? who(ctx) : null))) {
        return ctx.reply(card('plain', `${code(id)} ${on ? 'is already' : "isn't"} protected.`));
      }
      await record(ctx, on ? 'plugin.protect' : 'plugin.unprotect', id);
      log.notice(`Plugin ${id} ${on ? 'protected' : 'unprotected'} by ${who(ctx)}`);
      const guildsOff = countsFor(id).off;
      return ctx.reply(
        card(
          'ok',
          on
            ? [
                `Protected ${code(id)}`,
                'Only bot root can start, stop or configure it now, or switch it off in a server.',
                guildsOff > 0 && `It's still off in ${guildsOff} server(s) that switched it off before.`,
              ]
            : [`Unprotected ${code(id)}`, 'Bot admins can start, stop and configure it again.'],
        ),
      );
    },
  };
}

const remove: Command = {
  name: 'remove',
  description:
    'Delete a plugin repo; its plugins are disabled (their data is kept). Running ones get 30s to finish; --force cuts them off at once.',
  options: [
    { name: 'repo', type: 'string', description: `The repo's name (see root plugins repos)` },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for its plugins to finish" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const name = ctx.options.repo as string;
    const force = ctx.options.force === true;
    const repo = (await listRepos()).find((r) => r.name === name);
    if (!repo) return ctx.reply(card('bad', [`No repo called ${code(name)}`, `\`${ctx.prefix}root plugins repos\` lists them.`]));
    const label = labels(await findPluginFolders());
    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [
        `Remove **${name}**?`,
        'Its files are deleted. Its plugins are disabled; their data is kept.',
        force && 'Running ones are cut off at once (**--force**).',
        '',
        repo.plugins.length ? 'Its plugins:' : 'It has no plugins.',
        ...repo.plugins.map((p) => `\`${label(p.path)}\``),
        ...stopsToo(
          repo.plugins.map((p) => p.path),
          label,
        ),
      ]),
    );
    if (!ok) return prompt.edit(no());
    const unclean: string[] = [];
    await removeRepo(name, async (paths) => {
      if (!force && paths.some((p) => plugins.some((l) => l.path === p)))
        await prompt.edit(card('plain', [`Removing **${name}**…`, graceText('Its plugins get')])).catch(() => {});
      // All at once: each gets the whole grace, not a share of it.
      await Promise.all(
        paths.map(async (path) => {
          // From the scan: a stopped plugin isn't loaded, but its settings are declared.
          const id = repo.plugins.find((p) => p.path === path)?.id ?? plugins.find((p) => p.path === path)?.meta.id;
          const { problem, unclean: others = [] } = await unloadPlugin(path, { force });
          forgetPlugin(path, id);
          for (const o of others) unclean.push(`\`${label(o.path)}\`: ${o.problem}`);
          if (problem) unclean.push(`\`${label(path)}\`: ${problem}`);
        }),
      );
    });
    await loadWaiting(ctx.client);
    log.notice(`Plugin repo ${name} removed by ${who(ctx)}${force ? ' (--force)' : ''}`);
    await record(ctx, 'repo.remove', name, force ? { force } : undefined);
    // A plugin that didn't stop cleanly may still load files from the deleted folder.
    await prompt.edit(
      card(unclean.length ? 'bad' : 'ok', [
        `Removed **${name}**`,
        ...(unclean.length
          ? [
              '',
              "⚠️ These didn't stop cleanly and may still be running:",
              ...unclean,
              `Restart the bot to end them: \`${ctx.prefix}root restart\``,
            ]
          : []),
      ]),
    );
  },
};

/**
 * One repo's pending update, for the prompt: the commits, then what happens to its plugins (new, removed, changed, or
 * not loading afterwards; the rest are counted).
 */
export function describeUpdate(u: PendingUpdate, maxCommits = 10) {
  const commits = u.commits.slice(0, maxCommits).map((c) => `• ${code(c, 100)}`);
  if (u.count > commits.length) commits.push(`• …and ${u.count - commits.length} more`);
  const { changed, shared } = pluginChanges(u);
  const lines: string[] = [];
  let same = 0;
  for (const p of u.plugins) {
    const was = u.before.find((b) => b.path === p.path);
    const id = `\`${p.meta?.id ?? p.path}\``;
    const [old, now] = [was?.meta?.version, p.meta?.version];
    const why = incompatible(p);
    const what = !was
      ? `new${now ? ` · v${now}` : ''}`
      : old !== now
        ? `${old ? `v${old}` : '?'} → ${now ? `v${now}` : '?'}`
        : changed.has(p.path)
          ? `v${now ?? '?'} · changed, same version`
          : null;
    if (what || why) lines.push(`${id} ${what ?? `v${now ?? '?'} · unchanged`}${why ? ` · ⛔ ${why}` : ''}`);
    else same++;
  }
  for (const b of u.before) if (!u.plugins.some((p) => p.path === b.path)) lines.push(`\`${b.meta?.id ?? b.path}\` **removed**`);
  const others = `${same} ${lines.length ? 'more ' : ''}plugin${same === 1 ? '' : 's'}`;
  // A shared folder or the repo's own package.json can change any of them.
  if (same) lines.push(shared ? `${others}: files they may share changed` : `${others} unchanged`);
  if (!u.plugins.length) lines.push('**No plugins** afterwards');
  const head = `**${u.name}** \`${u.from.slice(0, 7)}\` → \`${u.to.slice(0, 7)}\` · ${u.count} commit${u.count === 1 ? '' : 's'}`;
  return joinLines([head, ...commits, '', 'Changes', ...lines]);
}

/**
 * One line per plugin whose declared settings change in the update (added, removed, newly required), and for
 * an enabled one that will lack a newly required setting, that it won't load until it's set, and where.
 */
export async function describeSettingsChanges(pending: PendingUpdate[], enabled: Set<string>, prefix: string) {
  const lines: string[] = [];
  // The short form, for a prompt that can't hold the full one: what blocks loading stays, the rest is counted.
  const blocking: string[] = [];
  let changed = 0;
  for (const u of pending) {
    for (const p of u.plugins) {
      if (!p.meta) continue;
      const was = u.before.find((b) => b.path === p.path)?.meta;
      // Its declared id changes (and root gave it none): its settings and data stay under the old one.
      if (was && was.id !== p.meta.id) {
        const line = `⚠️ \`${p.path}\` changes its id from \`${was.id}\` to \`${p.meta.id}\`: its settings and data stay under \`${was.id}\`. To keep them, after updating (it starts under \`${p.meta.id}\` once, with an empty config file): \`${prefix}root plugins id ${p.path} ${was.id}\`.`;
        lines.push(line);
        blocking.push(line);
      }
      const change = await settingsChange(was, p.meta, prefix);
      if (!change) continue;
      const names = (ks: string[]) => ks.map((k) => `\`${k}\``).join(', ');
      const what = [
        change.added.length ? `added ${names(change.added)}` : '',
        change.removed.length ? `removed ${names(change.removed)}` : '',
        change.required.length ? `now required: ${names(change.required)}` : '',
        ...change.groups.map((g) => `now required: one of ${g.map((k) => `\`${k}\``).join(' / ')}`),
      ].filter(Boolean);
      lines.push(`⚙️ \`${p.path}\` settings: ${what.join(' · ')}`);
      changed++;
      if (change.missing && enabled.has(p.path)) {
        lines.push(`⚠️ It won't load after the update until they're set: ${sentence(change.missing)}`);
        blocking.push(`⚠️ \`${p.path}\` won't load after the update until they're set: ${sentence(change.missing)}`);
      }
    }
  }
  const short = [...(changed ? [`⚙️ Settings change in ${changed} plugin(s).`] : []), ...blocking].join('\n');
  return { full: lines.join('\n'), short };
}

const update: Command = {
  name: 'update',
  description: 'Fetch plugin repos (all, or one), show the new commits, and apply them after you confirm.',
  usage: '[repo]',
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const [name] = ctx.args;
    let preview: Awaited<ReturnType<typeof previewUpdates>>;
    try {
      preview = await whileTyping(ctx, () => previewUpdates(name)); // fetches every repo
    } catch (error) {
      return ctx.reply(card('bad', ["Couldn't check for updates", sentence((error as Error).message)]));
    }
    const { pending } = preview;
    // Repos that couldn't be checked are reported, and don't stop the others from updating.
    const unchecked = preview.failed.map((f) => `⚠️ **${f.name}** couldn't be checked: ${f.error}`).join('\n');
    if (!pending.length) {
      if (unchecked) return ctx.reply(card('bad', [unchecked, '', 'Nothing else to update.']));
      return ctx.reply(card('plain', name ? `${code(name)} is up to date.` : 'All plugin repos are up to date.'));
    }
    // Enabled plugins whose lockfile changes in this update: confirming approves the new lockfiles.
    const enabled = await enabledPaths();
    const toApprove = (
      await Promise.all(
        pending
          .flatMap((u) => u.plugins)
          .filter((p) => p.deps && enabled.has(p.path))
          .map(async (p) => ((await isApproved(p.path, p.deps!.lockHash)) ? null : p)),
      )
    ).filter((p) => p !== null);
    const depsNote = toApprove.map((p) => describeDeps(p.path, p.deps!)).join('\n\n');
    const summary = pending.map((u) => describeUpdate(u, pending.length > 1 ? 5 : 10)).join('\n\n');
    const settings = await describeSettingsChanges(pending, enabled, ctx.prefix);
    // Plugins (of any repo) that lose one they require: always shown, it stops them loading.
    const now = await findPluginFolders();
    const updated = new Set(pending.map((u) => u.name));
    const after = [...now.filter((f) => !f.repo || !updated.has(f.repo)), ...pending.flatMap((u) => u.plugins)];
    const broken = brokenByUpdate(now, after, enabled).join('\n');
    for (const form of ['full', 'short'] as const) settings[form] = [broken, settings[form]].filter(Boolean).join('\n');
    // Within one card: the commits are cut first. What ✅ approves (the dependencies) and the question stay
    // whole; the settings note stays whole if it fits beside them, else its short form (what blocks loading),
    // else that goes first, so it's the last to be cut.
    const approves = depsNote ? `\n\n${depsNote}\n✅ also approves these dependencies.` : '';
    if (approves.length + unchecked.length > CARD_MAX - 200)
      return ctx.reply(
        card('bad', [
          "Can't show it all in one prompt",
          'The updates bring too many dependencies to approve at once. Update one repo at a time:',
          ...pending.map((u) => `\`${ctx.prefix}root plugins update ${u.name}\``),
        ]),
      );
    const shown = (tone: Tone, ...end: string[]) => {
      const kept = `${approves}\n\n${end.filter(Boolean).join('\n\n')}`;
      const fits = (note: string) => note.length + kept.length + 300 <= CARD_MAX; // room for a few commits
      const note = fits(settings.full) ? settings.full : fits(settings.short) ? settings.short : null;
      const text =
        note === null
          ? fitMessage(`${settings.short}\n\n${summary}`, kept, CARD_MAX)
          : fitMessage(summary, `${note ? `\n\n${note}` : ''}${kept}`, CARD_MAX);
      return card(tone, text, { title: 'Plugin updates' });
    };
    const { ok, no, prompt } = await confirm(ctx, shown('ask', unchecked, 'Apply and restart?'));
    if (!ok) return prompt.edit(no());
    await prompt.edit(shown('plain', '**Updating…**')).catch(() => {});
    const { applied, failed } = await applyUpdates(pending, who(ctx));
    const failures = failed.map((f) => `⛔ **${f.name}** not updated (kept the old commit): ${f.error}`).join('\n');
    if (!applied.length) return prompt.edit(shown('bad', failures, '**Nothing changed**, so no restart.'));
    for (const u of applied) await record(ctx, 'repo.update', u.name, { from: u.from, to: u.to });
    // Installed by the loader after the restart.
    for (const p of toApprove.filter((p) => applied.some((u) => u.name === p.path.split('/')[0]))) {
      await approve(p.path, p.deps!.lockHash, who(ctx));
      await record(ctx, 'plugin.approve', p.path, { lockHash: p.deps!.lockHash, packages: p.deps!.total, scripts: p.deps!.allowed });
      log.notice(`Dependencies of ${p.path} approved by ${who(ctx)} (with the update)`);
    }
    log.notice(`Plugin repos updated by ${who(ctx)}`, {
      updates: applied.map((u) => `${u.name} ${u.from.slice(0, 7)}..${u.to.slice(0, 7)}`),
      ...(failed.length ? { failed: failed.map((f) => f.name) } : {}),
    });
    await prompt.edit(shown(failures ? 'bad' : 'ok', failures, '**Updated.** Restarting…')).catch(() => {}); // it restarts regardless
    await restart('plugin repos updated');
  },
};

const restartCmd: Command = {
  name: 'restart',
  description: 'Restart the bot (reloads all plugins).',
  run: async (ctx) => {
    log.notice(`Restart requested by ${who(ctx)}`);
    await record(ctx, 'bot.restart', '');
    await ctx.reply(card('plain', 'Restarting…'));
    await restart(`requested by ${ctx.user.username}`);
  },
};

const debug: Command = {
  name: 'debug',
  description: 'Show or toggle debug mode: debug logs, error details in replies, guardrails off. Stored in the database.',
  usage: '[on|off]',
  run: async (ctx) => {
    const [mode] = ctx.args;
    let note = '';
    if (mode === 'on' || mode === 'off') {
      if (resolve('core', 'debug').source === 'env') {
        // BARISTA_DEBUG is set in the environment, which wins over the database: override for this run only.
        setDebug(mode === 'on');
        note = 'BARISTA_DEBUG is set in the environment, so this lasts until the next restart.';
      } else {
        await setSetting('core', 'debug', mode, who(ctx)); // a database error goes to the error handler
        setDebug(null);
      }
      refreshStatus(ctx.client); // status shows "DEBUG: commit …" while debug is on
      log.notice(`Debug mode turned ${mode} by ${who(ctx)}`);
      await record(ctx, 'setting.set', 'core.debug', { value: mode === 'on', untilRestart: !!note });
    }
    return ctx.reply(
      card(mode === 'on' || mode === 'off' ? 'ok' : 'plain', [
        `Debug mode is **${isDebug() ? 'on' : 'off'}**`,
        isDebug() && 'Debug logs are shown, and replies include error details.',
        note,
      ]),
    );
  },
};

const helpPage: Command = {
  name: 'helppage',
  description: 'Regenerate the web help page (core help_page_path) from the loaded plugins.',
  run: async (ctx) => {
    if (!coreSettings.helpPagePath()) {
      return ctx.reply(
        card('bad', ['No help page configured', `Set it with \`${ctx.prefix}admin config set core help_page_path public/help.html\`.`]),
      );
    }
    const written = await writeHelpPage(ctx.client.user?.username ?? 'Bot');
    if (!written) return ctx.reply(card('bad', ["Couldn't write the help page", 'The logs say why.']));
    const url = coreSettings.helpUrl();
    return ctx.reply(card('ok', [`Help page written to \`${written}\``, url]));
  },
};

/** The !root group. Exported so plugins' root commands can be mounted under it. */
export const rootGroup: Command = {
  name: 'root',
  description: 'Bot root: plugins, restarts, debug mode.',
  requiredRole: 'root',
  // Not on the group: see withEmbeds.
  subcommands: withEmbeds([
    {
      name: 'plugins',
      description: 'Inspect, enable and disable plugins; manage plugin repos.',
      subcommands: [
        pluginsList,
        pluginsInfo,
        repos,
        add,
        enable,
        approveCmd,
        disable,
        update,
        remove,
        protection(true),
        protection(false),
        idCommand,
      ],
    },
    restartCmd,
    debug,
    helpPage,
  ]),
};

export const rootModule: Module = {
  id: 'root',
  title: 'Root',
  description: 'Changes to the bot itself (bot root only).',
  commands: [rootGroup],
};
