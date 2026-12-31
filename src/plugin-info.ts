import { EmbedBuilder } from '@fluxerjs/core';
import { sourceLabel } from './admin-util.js';
import { build } from './build.js';
import { depsState } from './deps.js';
import { usageLine } from './help.js';
import { permissionLabel } from './permissions.js';
import { emojiOf, labels, stateOf } from './plugin-list.js';
import { disabledPlugins, leaves, plugins } from './registry.js';
import { enabledPlugins, findPluginFolders, idLabel, type PluginFolder, protectedIds, repoRows } from './repos.js';
import { declaredId, needText, usersOf } from './requires.js';
import { countsFor } from './rules.js';
import { describeScope, scopes } from './settings.js';
import { clip, fitLines, plural } from './text.js';
import { API_VERSION, checkApiVersion, checkFluxerRange } from './version.js';

/* One plugin's details: `!root plugins info`, and the plugin menu (plugin-menu.ts). */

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

/**
 * `full` (root): also where its code is from, its API versions and dependencies, and how many servers switched it off.
 * Settings are named with their source, never their value.
 */
export async function infoEmbed(folder: PluginFolder, { full, prefix }: { full: boolean; prefix: string }) {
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
    .setTitle(folder.title ?? label(folder.path))
    .setDescription(clip(meta?.description ?? folder.problem ?? '', 1000) || null)
    .addFields(
      ...(full ? [{ name: 'Path', value: `\`${folder.path}\``, inline: true }] : []),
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
            ...(full
              ? [
                  { name: 'API', value: apiLine(meta.api), inline: true },
                  { name: 'fluxer.js', value: fluxerLine(meta.fluxer), inline: true },
                ]
              : []),
          ]
        : []),
      ...(full ? [{ name: 'From', value: meta?.repository && !repo ? `${from} · ${meta.repository}` : from }] : []),
    );
  if (meta?.config && Object.keys(meta.config).length) {
    // Settings are declared when a plugin loads, so only a loaded one has values (and an `admin config`
    // scope). For any other, list what it declares: another plugin may hold the same id.
    // Declared also for a plugin blocked by a missing setting (so it can be set).
    const value =
      loaded || scopes().includes(meta.id)
        ? `${describeScope(meta.id)
            .map((s) => `${s.missing ? '⚠️ ' : ''}\`${s.key}\` ${s.display === undefined ? '— ' : ''}(${sourceLabel(s)})`)
            .join('\n')}\n\`${prefix}admin config ${meta.id}\` for details`
        : `${Object.keys(meta.config)
            .map((k) => `\`${k}\``)
            .join(', ')}\n(set once it's loaded)`;
    embed.addFields({ name: 'Settings', value: fitLines(value, 1024) });
  }
  if (full && meta?.hasDependencies) {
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
          return `${needText(id, range)}${by && full ? ` · \`${by.path}\`` : ''}`;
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
  if (full && guildsOff) embed.addFields({ name: 'Off in', value: `${plural(guildsOff, 'server')}, by their own choice` });
  if (users.length) embed.addFields({ name: 'Needed by', value: clip(users.join(', '), 1024) });
  if (loaded) {
    const all = loaded.commands.flatMap(leaves);
    const perms = [...new Set(all.flatMap((c) => c.botPermissions ?? []))];
    embed.addFields(
      { name: 'Commands', value: fitLines(all.map((c) => `\`${usageLine(c, prefix)}\` — ${c.description}`).join('\n') || '—', 1024) },
      { name: 'Bot permissions', value: perms.length ? perms.map(permissionLabel).join(', ') : '—' },
    );
  }
  return embed;
}
