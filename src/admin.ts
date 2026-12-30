import { EmbedBuilder } from '@fluxerjs/core';
import { recorder, sourceLabel, who, withEmbeds } from './admin-util.js';
import { card, sentence } from './card.js';
import { clip, code, plain } from './text.js';
import { recentAudit } from './audit.js';
import { jobsOf, jobsSummary } from './jobs.js';
import { createLogger } from './logger.js';
import { chunk, paginate } from './paginate.js';
import type { Command } from './plugin.js';
import { plugins, type Module } from './registry.js';
import { checkRootOnly, pluginsGroup } from './operate.js';
import { findPluginFolders, protectedIds, type PluginFolder } from './repos.js';
import {
  configFileName,
  definitionsOf,
  describeScope,
  missingRequired,
  missingSettings,
  resolve,
  scopes,
  setSetting,
  unsetSetting,
} from './settings.js';
import { setStatusTemplate } from './status.js';

/*
 * !admin: running the bot day to day (settings, status, the audit log). Admin role or above, inherited
 * from the group. Root-only settings are refused here unless the caller is root. Plugin commands that
 * require the admin role are mounted here too.
 */

const log = createLogger('admin');
const record = recorder('admin');

const status: Command = {
  name: 'status',
  description: 'Set the bot status (placeholders {prefix}, {guilds}), or reset it to the default. Stored in the database.',
  usage: '<text|reset>',
  run: async (ctx) => {
    const rest = ctx.rest;
    if (!rest) return ctx.usage();
    const text = rest === 'reset' ? null : rest;
    try {
      const shown = await setStatusTemplate(ctx.client, text, who(ctx));
      log.notice(`Status ${text === null ? 'reset' : 'changed'} by ${who(ctx)}`, { status: shown });
      await record(ctx, text === null ? 'setting.unset' : 'setting.set', 'core.status', text === null ? {} : { value: text });
      return ctx.reply(card('ok', [text === null ? 'Status back to the default' : 'Status set', code(shown)]));
    } catch (error) {
      return ctx.reply(card('bad', ["Couldn't change the status", sentence((error as Error).message)]));
    }
  },
};

/**
 * A scope's title: "<bot name>'s global settings" for core, else its plugin's (the loaded one's, or the
 * folder's for one that isn't loaded), unless that's just its id.
 */
function scopeTitle(scope: string, client: { user?: { username: string } | null }, folders: PluginFolder[]) {
  if (scope === 'core') return `${client.user?.username ?? 'The bot'}'s global settings`;
  const title = plugins.find((p) => p.meta.id === scope)?.meta.title ?? folders.find((f) => f.id === scope)?.title;
  return title && title !== scope ? title : undefined;
}

/** A plugin scope whose plugin isn't loaded (declared for a plugin blocked by a missing setting). */
const notLoaded = (scope: string) => scope !== 'core' && !plugins.some((p) => p.meta.id === scope);

const config: Command = {
  name: 'config',
  description: 'Show settings: all scopes, or one scope (core, or a plugin by its id).',
  usage: '[scope]',
  run: async (ctx) => {
    const [scope] = ctx.args;
    const [prot, folders] = await Promise.all([protectedIds(), findPluginFolders()]);
    if (!scope) {
      const all = scopes();
      // One line per scope, a blank line apart (Fluxer packs fields, and dense lines, with no gap). Plugins
      // without settings are listed together at the end.
      const label = (s: string) => {
        const title = scopeTitle(s, ctx.client, folders);
        return `${prot.has(s) ? '🛡️ ' : ''}**${s}**${title ? ` (${clip(title, 100)})` : ''}`;
      };
      const withSettings = all.filter((s) => describeScope(s).length);
      const without = all.filter((s) => !describeScope(s).length);
      const lines = withSettings.map((s) => {
        const count = describeScope(s).length;
        const missing = missingRequired(s);
        return [
          `${missing.length ? '⚠️ ' : ''}${label(s)}`,
          notLoaded(s) ? 'not loaded' : '',
          `${count} setting${count === 1 ? '' : 's'}`,
          missing.length ? `missing: ${missing.map((k) => `\`${k}\``).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
      });
      if (without.length) lines.push(`**Plugins without settings**\n${without.map((s) => `- ${label(s)}`).join('\n')}`);
      return ctx.reply(
        card('plain', lines.join('\n\n'), {
          title: `Settings: ${all.length} scope${all.length === 1 ? '' : 's'}`,
          footer: `${all.some((x) => prot.has(x)) ? '🛡️ protected: root only · ' : ''}${ctx.prefix}admin config <scope> for details`,
        }),
      );
    }
    if (!scopes().includes(scope))
      return ctx.reply(card('bad', [`No settings under ${code(scope)}`, `\`${ctx.prefix}admin config\` lists what has some.`]));
    const settings = describeScope(scope);
    const missing = settings.filter((s) => s.missing).length;
    const title = scopeTitle(scope, ctx.client, folders);
    // "Bartender's global settings (core)"; "Settings: Add Emote (addemote)" for a plugin.
    const heading = title ? `${clip(title, 100)} (${scope})` : scope;
    // One block per setting in the description, a blank line apart: Fluxer packs fields with no gap between them.
    const blocks = settings.map((s) => {
      const value = s.display === undefined ? '—' : code(s.display, 200);
      const tags = [
        sourceLabel(s),
        s.def.secret ? 'secret' : '',
        s.def.restart ? 'restart to apply' : '',
        s.def.rootOnly ? 'root only' : '',
        s.source === 'env' ? code(s.envName) : '',
        s.source === 'file' ? code(configFileName(scope)) : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `${s.missing ? '⚠️ ' : ''}**${s.key}** · ${value} · ${tags}\n*${plain(s.def.description)}*`;
    });
    const notes = [
      missing ? `⚠️ ${missing} required setting${missing === 1 ? '' : 's'} not set` : '',
      notLoaded(scope) ? `Not loaded: \`${ctx.prefix}admin plugins start ${scope}\` loads it once its required settings are set.` : '',
      prot.has(scope) ? '🛡️ Protected: only bot root can change these.' : '',
      settings.length ? '' : 'This scope has no settings.',
    ].filter(Boolean);
    // The notes on every page: they're about the whole scope.
    const pages = chunk(blocks, 10);
    return paginate(ctx, pages.length, (page, reactions) => {
      const paging =
        pages.length > 1 ? `\n${reactions ? '⬅️ previous · ➡️ next (' : ''}page ${page + 1}/${pages.length}${reactions ? ')' : ''}` : '';
      return card('plain', [...notes, ...pages[page]!].join('\n\n'), {
        title: scope === 'core' ? heading : `Settings: ${heading}`,
        footer: `${ctx.prefix}admin config set ${scope} <key> <value> · ${ctx.prefix}admin config unset ${scope} <key>${paging}`,
      }).embeds[0]!;
    });
  },
  subcommands: [
    {
      name: 'set',
      description: "Store a setting (not secrets: the core's come from the environment or *_FILE, a plugin's from config/<id>.yaml).",
      options: [
        { name: 'scope', type: 'string', description: 'core, or a plugin by its id' },
        { name: 'key', type: 'string', description: 'The setting' },
        {
          name: 'value',
          type: 'string',
          rest: true,
          description: 'Its new value (quotes around it are dropped; --value for one starting with --)',
        },
      ],
      run: async (ctx) => {
        const { scope, key } = ctx.options as { scope: string; key: string };
        // The rest of the text, spacing kept. One pair of matching outer quotes is dropped, so
        // `set core status "{prefix}help | hi"` stores the text, not the quotes.
        const value = (ctx.options.value as string).replace(/^(["'])([\s\S]*)\1$/, '$2');
        if (!value) return ctx.usage();
        try {
          await checkRootOnly(ctx, scope, key);
          const stored = await setSetting(scope, key, value, who(ctx));
          log.notice(`Setting ${scope}.${key} changed by ${who(ctx)}`, { value: String(stored) });
          await record(ctx, 'setting.set', `${scope}.${key}`, { value: stored });
          // Never loaded as a side effect of a setting: say how to start it.
          return ctx.reply(
            card('ok', [
              `Set \`${scope}.${key}\``,
              code(String(stored)),
              !!definitionsOf(scope)[key]?.restart && 'It applies after a restart.',
              notLoaded(scope) && `\`${scope}\` isn't running: \`${ctx.prefix}admin plugins start ${scope}\` loads it.`,
            ]),
          );
        } catch (error) {
          return ctx.reply(card('bad', [`Couldn't set ${code(`${scope}.${key}`)}`, sentence((error as Error).message)]));
        }
      },
    },
    {
      name: 'unset',
      description: 'Remove a stored setting (back to its default; a required one blocks the plugin until set again).',
      usage: '<scope> <key>',
      run: async (ctx) => {
        const [scope, key] = ctx.args;
        if (!scope || !key) return ctx.usage();
        try {
          await checkRootOnly(ctx, scope, key);
          await unsetSetting(scope, key);
          log.notice(`Setting ${scope}.${key} reset by ${who(ctx)}`);
          await record(ctx, 'setting.unset', `${scope}.${key}`);
          // A required setting: nothing to go back to. A running plugin keeps going; the next load is blocked.
          const { keys, groups } = missingSettings(scope);
          if (keys.includes(key) || groups.some((g) => g.includes(key))) {
            const running = plugins.some((p) => p.meta.id === scope);
            const when = running ? "after a restart until it's set again (it keeps running until then)" : "until it's set again";
            return ctx.reply(card('ok', [`Removed \`${scope}.${key}\``, `⚠️ It's required, so ${code(scope)} won't load ${when}.`]));
          }
          return ctx.reply(
            card('ok', [
              `Removed \`${scope}.${key}\``,
              `It's back to ${resolve(scope, key).source === 'env' ? 'the environment value' : 'its default'}.`,
            ]),
          );
        } catch (error) {
          return ctx.reply(card('bad', [`Couldn't unset ${code(`${scope}.${key}`)}`, sentence((error as Error).message)]));
        }
      },
    },
  ],
};

const auditCmd: Command = {
  name: 'audit',
  description: 'The audit log (who changed what): the newest 100 entries, newest first.',
  usage: '[page]',
  run: async (ctx) => {
    const [n = '1'] = ctx.args;
    if (!/^\d+$/.test(n)) return ctx.usage();
    const rows = await recentAudit({ limit: 100 });
    if (!rows.length) return ctx.reply(card('plain', 'The audit log is empty.'));
    const blocks = rows.map((r) => {
      const by = r.actor ? plain(r.actor, 100) : 'the bot';
      const where = r.guild_id ? ` · server \`${r.guild_id}\`` : '';
      return `${when(Date.parse(r.at))} · **${by}**${where}\n${r.source} \`${r.action}\`${r.target ? ` ${code(r.target)}` : ''}`;
    });
    const pages = chunk(blocks, 10);
    return paginate(
      ctx,
      pages.length,
      (page, reactions) =>
        card('plain', pages[page]!.join('\n\n'), {
          title: 'Audit log',
          footer:
            pages.length < 2
              ? undefined
              : reactions
                ? `⬅️ previous · ➡️ next (page ${page + 1}/${pages.length})`
                : `page ${page + 1}/${pages.length} · ${ctx.prefix}admin audit <page>`,
        }).embeds[0]!,
      { start: Number(n) - 1 },
    );
  },
};

const when = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

const jobsCmd: Command = {
  name: 'jobs',
  description: "Plugins' scheduled jobs: per plugin, or one plugin's (never their payloads). Read-only.",
  options: [{ name: 'plugin', type: 'string', required: false, description: 'A plugin id or path' }],
  run: async (ctx) => {
    const query = ctx.options.plugin as string | undefined;
    if (!query) {
      const rows = jobsSummary();
      if (!rows.length) return ctx.reply(card('plain', 'No scheduled jobs.'));
      const lines = rows.map((r) => {
        const parts = [
          `${r.stored} stored`,
          r.waiting ? `${r.waiting} waiting` : '',
          r.running ? `${r.running} running` : '',
          r.skipped ? `${r.skipped} skipped as too late` : '',
          r.gaveUp ? `⚠️ ${r.gaveUp} given up` : '',
          r.broken ? `⚠️ ${r.broken} can't be scheduled` : '',
          r.noHandler ? `⚠️ ${r.noHandler} without a handler` : '',
          r.next ? `next ${when(r.next.at)} (${code(r.next.key, 60)})` : '',
        ].filter(Boolean);
        return `**${r.id}**${r.loaded ? '' : ' (not loaded)'}: ${parts.join(' · ')}`;
      });
      const pages = chunk(lines, 15);
      return paginate(ctx, pages.length, (page, reactions) =>
        new EmbedBuilder()
          .setTitle('Scheduled jobs')
          .setDescription(pages[page]!.join('\n'))
          .setFooter({
            text: `Counts since the bot started. ${ctx.prefix}admin jobs <plugin> for one plugin's.${pages.length > 1 && reactions ? ` ⬅️ ➡️ page ${page + 1}/${pages.length}` : ''}`,
          }),
      );
    }
    const id = plugins.find((p) => p.path === query || p.meta.id === query)?.meta.id ?? query;
    const list = jobsOf(id);
    if (!list.length) return ctx.reply(card('plain', `No scheduled jobs under ${code(id)}.`));
    const lines = list.map((j) => {
      const state =
        j.state === 'gaveUp'
          ? '⚠️ given up (cut off 3 times)'
          : j.state === 'broken'
            ? "⚠️ can't be scheduled (its repeat doesn't read)"
            : j.state === 'running'
              ? `running since ${when(j.runningSince!)}`
              : j.state === 'queued'
                ? 'waiting to run'
                : j.left
                  ? 'waits: the bot left its server'
                  : j.held
                    ? 'waits: the plugin is off in its server'
                    : `next ${when(j.due)}`;
      return `${code(j.key, 80)} · ${code(j.name, 40)} · ${state}${j.repeat ? ` · ${j.repeat}` : ''}${j.noHandler ? ' · ⚠️ no handler' : ''}`;
    });
    const pages = chunk(lines, 15);
    return paginate(ctx, pages.length, (page, reactions) =>
      new EmbedBuilder()
        .setTitle(`Scheduled jobs: ${id} (${list.length})`)
        .setDescription(pages[page]!.join('\n'))
        .setFooter({ text: pages.length > 1 && reactions ? `⬅️ ➡️ page ${page + 1}/${pages.length}` : `${list.length} job(s)` }),
    );
  },
};

/** The !admin group. Exported so plugins' admin commands can be mounted under it. */
export const adminGroup: Command = {
  name: 'admin',
  description: 'Bot administration: settings, status, audit log, running plugins, scheduled jobs.',
  requiredRole: 'admin',
  // Not on the group: see withEmbeds.
  subcommands: withEmbeds([config, status, auditCmd, pluginsGroup, jobsCmd]),
};

export const adminModule: Module = {
  id: 'admin',
  title: 'Admin',
  description: 'Bot administration (bot admins and root).',
  commands: [adminGroup],
};
