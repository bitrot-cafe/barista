import { recorder, who } from './admin-util.js';
import { card, type Line, sentence } from './card.js';
import { confirm } from './confirm.js';
import { isId } from './checks.js';
import {
  DELETED_USER,
  deleteGuildData,
  deletePluginData,
  deleteUserData,
  type GuildData,
  guildData,
  holdsAnything,
  isUserId,
  pluginExtras,
  type UserData,
  userData,
} from './data.js';
import { leftGuilds } from './guilds.js';
import { createLogger } from './logger.js';
import type { Command, CommandContext } from './plugin.js';
import { configExists } from './plugin-config.js';
import { describeData } from './plugin-ids.js';
import { RESERVED_IDS } from './plugin-meta.js';
import { plugins } from './registry.js';
import { dataUnder, enabledPaths, findPluginFolders, pluginIds } from './repos.js';
import { listedRoles } from './roles.js';
import { countsFor } from './rules.js';
import { configFileName } from './settings.js';
import { code, plain, plural } from './text.js';

/* `!root data`: what the bot stores about a user, under a plugin's id or for a server, and deleting it (data.ts). */

const log = createLogger('root');
const record = recorder('root');

const each = (list: { name: string; n: number }[], one: string, many?: string) =>
  list.map((l) => `${code(l.name)}: ${plural(l.n, one, many)}`).join(' · ');

/** What's stored about someone, a line per kind. */
function describe(d: UserData): Line[] {
  return [
    d.entries.length > 0 && `Plugin data${d.servers ? ` (in ${plural(d.servers, 'server')})` : ''}: ${each(d.entries, 'entry', 'entries')}`,
    d.jobs.length > 0 && `Scheduled jobs: ${each(d.jobs, 'job')}`,
    d.cooldowns > 0 && plural(d.cooldowns, 'stored cooldown'),
    d.rules > 0 &&
      `${plural(d.rules, 'server rule')} naming them${d.denies ? `, ${d.denies} of them a deny (they get back what it kept from them)` : ''}`,
    d.auditBy + d.auditAbout > 0 && `Audit log: ${plural(d.auditBy, 'entry', 'entries')} by them, ${d.auditAbout} about them`,
    d.changed > 0 && `They were the last to change ${plural(d.changed, 'setting, plugin or rule', 'settings, plugins or rules')}`,
  ];
}

/** What names them and stays. */
function mentions({ mentions: m }: UserData, userId: string): Line[] {
  const roles = listedRoles(userId);
  const lines = [
    m.settings.length > 0 && `Settings: ${m.settings.map((s) => code(s)).join(', ')}`,
    m.entries.length > 0 && `Plugin data: ${each(m.entries, 'entry', 'entries')}`,
    m.jobs.length > 0 && `Scheduled jobs: ${each(m.jobs, 'job')}`,
    m.files.length > 0 && `Config files: ${m.files.map((f) => code(f)).join(', ')}`,
    roles.length > 0 && `\`permissions.yaml\`: ${roles.map((r) => code(r)).join(', ')}`,
  ].filter(Boolean);
  return lines.length ? ['', '**Also names them, and is not deleted**', ...lines] : [];
}

const user: Command = {
  name: 'user',
  description: "What the bot stores about a user, as counts; --delete deletes it, after ✅. An ID works for an account that's gone.",
  options: [
    // Not the `user` type: that looks the account up, and it may be gone.
    { name: 'user', type: 'string', description: 'A mention or an ID' },
    { name: 'delete', type: 'bool', required: false, description: 'Delete it' },
  ],
  run: async (ctx) => {
    const typed = (ctx.options.user as string).trim();
    const id = /^<@!?(\d+)>$/.exec(typed)?.[1] ?? typed;
    if (!isUserId(id)) return ctx.reply(card('bad', [`${code(typed, 100)} isn't a user`, 'Mention them, or use their ID.']));
    const data = await userData(id);
    const about = `<@${id}> (\`${id}\`)`;
    const named = mentions(data, id);
    if (!holdsAnything(data)) return ctx.reply(card('plain', [`Nothing is stored about ${about}`, ...named]));
    if (ctx.options.delete !== true)
      return ctx.reply(
        card('plain', [
          `Stored about ${about}`,
          '',
          ...describe(data),
          ...named,
          '',
          `\`${ctx.prefix}root data user ${id} --delete\` deletes it.`,
        ]),
      );

    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [
        `Delete what's stored about ${about}?`,
        '',
        ...describe(data),
        '',
        `Deleted: their plugin data, jobs, cooldowns and rules. In the audit log and on what they changed, they become "${DELETED_USER}".`,
        ...named,
        '',
        "**This can't be undone.**",
      ]),
    );
    if (!ok) return prompt.edit(no('Nothing was deleted.'));
    let gone: Awaited<ReturnType<typeof deleteUserData>>;
    try {
      gone = await deleteUserData(id);
    } catch (error) {
      log.error("Couldn't delete a user's data", error);
      return prompt.edit(card('bad', ["Couldn't delete it", 'Nothing was deleted. The log says why.']));
    }
    const { running, ...counts } = gone;
    // Their own data: the entry about it doesn't name them again.
    const actor = ctx.user.id === id ? { id: '', username: DELETED_USER } : ctx.user;
    await record({ user: actor }, 'data.user.delete', '', counts);
    log.notice(`A user's stored data was deleted${ctx.user.id === id ? ', by themselves' : ` by ${who(ctx)}`}`, counts);
    // The result doesn't name them.
    return prompt.edit(
      card('ok', [
        "Deleted that user's data",
        `${plural(gone.entries, 'entry', 'entries')} of plugin data, ${plural(gone.jobs, 'job')}, ${plural(gone.rules, 'server rule')}.`,
        running && '⚠️ One of their jobs was running: it finishes, and may store something. Check again in a minute.',
        '',
        '**What the bot can not delete**',
        'Messages in chat: your command above names them, so delete it too.',
        'The log channel, log files, and backups of the database.',
        'A name a plugin wrote into the audit log, and what plugins keep outside the bot.',
        named.length > 0 && 'What else named them, listed before.',
        '',
        'If they use the bot again, it stores new data.',
      ]),
    );
  },
};

/** Why `id`'s data can't be deleted now, or null. */
async function inUse(id: string, ctx: CommandContext) {
  const [enabled, folders, ids] = await Promise.all([enabledPaths(), findPluginFolders(), pluginIds()]);
  const holder =
    plugins.find((p) => p.meta.id === id)?.path ??
    folders.find((f) => f.id === id && enabled.has(f.path))?.path ??
    // Enabled, but gone from disk: its id can't be read, so go by the one root gave it, or its folder's name.
    [...enabled].find((path) => !folders.some((f) => f.path === path) && (ids.get(path) ?? path.split('/').pop()) === id);
  return holder ? [`${code(holder)} has this id and is enabled.`, `\`${ctx.prefix}root plugins disable ${holder}\` first.`] : null;
}

const plugin: Command = {
  name: 'plugin',
  description: "What's stored under a plugin's id; --delete deletes it, after ✅. For a plugin that's disabled or gone.",
  options: [
    { name: 'id', type: 'string', description: "The plugin's id" },
    { name: 'delete', type: 'bool', required: false, description: 'Delete it' },
  ],
  run: async (ctx) => {
    const id = ctx.options.id as string;
    if (RESERVED_IDS.has(id)) return ctx.reply(card('bad', `${code(id)} is the bot's own, not a plugin's.`));
    const file = await configExists(id);
    const data = await dataUnder(id, false);
    const { off, rules } = countsFor(id);
    const { approvals, cooldowns } = await pluginExtras(id);
    const some = data.settings + data.entries + data.jobs + off + rules + approvals + cooldowns > 0;
    const kept = [
      file && `\`${configFileName(id)}\` stays: it can hold secrets. Delete it yourself.`,
      data.protected && `${code(id)} stays protected (\`${ctx.prefix}root plugins unprotect ${id}\`).`,
    ];
    if (!some) return ctx.reply(card('plain', [`Nothing is stored under ${code(id)}`, ...kept]));
    const lines = [
      data.settings + data.entries + data.jobs > 0 && sentence(describeData(data)),
      off > 0 && `${plural(off, 'server')} switched it off.`,
      rules > 0 && `${plural(rules, 'server rule')} on it.`,
      cooldowns > 0 && `${plural(cooldowns, 'stored cooldown')} of its commands.`,
      approvals > 0 && 'The approval of its dependencies: enabling it asks again.',
    ];
    if (ctx.options.delete !== true)
      return ctx.reply(
        card('plain', [
          `Stored under ${code(id)}`,
          '',
          ...lines,
          ...kept,
          '',
          `\`${ctx.prefix}root data plugin ${id} --delete\` deletes it.`,
        ]),
      );
    const busy = await inUse(id, ctx);
    if (busy) return ctx.reply(card('bad', [`Can't delete the data of ${code(id)}`, ...busy]));
    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [`Delete everything stored under ${code(id)}?`, '', ...lines, ...kept, '', "**This can't be undone.**"]),
    );
    if (!ok) return prompt.edit(no('Nothing was deleted.'));
    const late = await inUse(id, ctx); // enabled while the prompt waited
    if (late) return prompt.edit(card('bad', [`Not deleted: the data of ${code(id)}`, ...late]));
    let gone: Awaited<ReturnType<typeof deletePluginData>>;
    try {
      gone = await deletePluginData(id);
    } catch (error) {
      log.error(`Couldn't delete the data of ${id}`, error);
      return prompt.edit(card('bad', ["Couldn't delete it", 'Nothing was deleted. The log says why.']));
    }
    await record(ctx, 'data.plugin.delete', id, gone);
    log.notice(`Data of plugin ${id} deleted by ${who(ctx)}`, gone);
    return prompt.edit(
      card('ok', [
        `Deleted the data of ${code(id)}`,
        `${plural(gone.entries, 'entry', 'entries')}, ${plural(gone.settings, 'setting')}, ${plural(gone.jobs, 'job')}, ${plural(gone.rules, 'server rule')}${gone.cooldowns ? `, ${plural(gone.cooldowns, 'cooldown')}` : ''}${gone.approvals ? ', the approval of its dependencies' : ''}.`,
        ...kept,
      ]),
    );
  },
};

/** What's stored for a server, a line per kind. */
const describeGuild = (d: GuildData): Line[] => [
  d.settings > 0 && plural(d.settings, 'setting'),
  d.entries.length > 0 && `Plugin data${d.users ? ` (about ${plural(d.users, 'user')})` : ''}: ${each(d.entries, 'entry', 'entries')}`,
  d.jobs.length > 0 && `Scheduled jobs: ${each(d.jobs, 'job')}`,
  d.cooldowns > 0 && plural(d.cooldowns, 'stored cooldown'),
  d.rules > 0 && plural(d.rules, 'server rule'),
  d.off > 0 && `${plural(d.off, 'plugin')} switched off`,
];

const leftAgo = (at: string) => `<t:${Math.floor(Date.parse(at) / 1000)}:R>`;
/** The bot is in it, or isn't known to have left. */
const isIn = (id: string, d: GuildData, ctx: CommandContext) => ctx.client.guilds?.has(id) || (!!d.guild && d.guild.left_at === '');

const LISTED = 25;
const guild: Command = {
  name: 'guild',
  aliases: ['server'],
  description:
    "What's stored for a server, as counts; --delete deletes it, after ✅, once the bot has left. Without an ID: the servers it left.",
  options: [
    { name: 'id', type: 'string', required: false, description: "The server's ID" },
    { name: 'delete', type: 'bool', required: false, description: 'Delete it' },
  ],
  run: async (ctx) => {
    const id = (ctx.options.id as string | undefined)?.trim();
    if (!id) {
      const left = await leftGuilds();
      if (!left.length) return ctx.reply(card('plain', 'The bot has not left any server it still knows of.'));
      return ctx.reply(
        card('plain', [
          `Servers the bot left (${left.length})`,
          '',
          ...left.slice(0, LISTED).map((g) => `${code(g.guild_id)} · ${plain(g.name || '?', 100)} · left ${leftAgo(g.left_at)}`),
          left.length > LISTED && `and ${left.length - LISTED} more`,
          '',
          `\`${ctx.prefix}root data guild <id>\` shows what's stored for one.`,
        ]),
      );
    }
    if (!isId(id))
      return ctx.reply(card('bad', [`${code(id, 100)} isn't a server's ID`, `\`${ctx.prefix}root data guild\` lists the ones it left.`]));
    const data = await guildData(id);
    const name = data.guild?.name ? `**${plain(data.guild.name, 100)}** (${code(id)})` : code(id);
    const kept =
      data.audit > 0 && `${plural(data.audit, 'audit log entry', 'audit log entries')} from there ${data.audit === 1 ? 'stays' : 'stay'}.`;
    const lines = describeGuild(data);
    if (!data.guild && !lines.some(Boolean)) return ctx.reply(card('plain', [`Nothing is stored for ${name}`, kept]));
    const about = [
      ...(lines.some(Boolean) ? lines : ['Only that the bot was there.']),
      data.guild?.left_at && `The bot left it ${leftAgo(data.guild.left_at)}. Its scheduled jobs wait.`,
      kept,
    ];
    const present = isIn(id, data, ctx);
    if (ctx.options.delete !== true)
      return ctx.reply(
        card('plain', [
          `Stored for ${name}`,
          '',
          ...about,
          '',
          present
            ? "The bot is in this server: what's stored can be deleted once it has left."
            : `\`${ctx.prefix}root data guild ${id} --delete\` deletes it.`,
        ]),
      );
    const refusal = (what: string) =>
      card('bad', [what, "The bot is in this server, and what's stored is in use. Remove the bot from it first."]);
    if (present) return ctx.reply(refusal(`Can't delete what's stored for ${name}`));
    const { ok, no, prompt } = await confirm(
      ctx,
      card('ask', [`Delete everything stored for ${name}?`, '', ...about, '', "**This can't be undone.**"]),
    );
    if (!ok) return prompt.edit(no('Nothing was deleted.'));
    // It may have come back while the prompt waited.
    if (isIn(id, await guildData(id), ctx)) return prompt.edit(refusal(`Not deleted: what's stored for ${name}`));
    let gone: Awaited<ReturnType<typeof deleteGuildData>>;
    try {
      gone = await deleteGuildData(id);
    } catch (error) {
      log.error(`Couldn't delete the data of server ${id}`, error);
      return prompt.edit(card('bad', ["Couldn't delete it", 'Nothing was deleted. The log says why.']));
    }
    const { running, ...counts } = gone;
    await record(ctx, 'data.guild.delete', id, counts);
    log.notice(`Data of server ${id} deleted by ${who(ctx)}`, counts);
    return prompt.edit(
      card('ok', [
        `Deleted what was stored for ${name}`,
        `${plural(gone.entries, 'entry', 'entries')}, ${plural(gone.settings, 'setting')}, ${plural(gone.jobs, 'job')}, ${plural(gone.rules, 'server rule')}.`,
        running && '⚠️ One of its jobs was running: it finishes, and may store something. Check again in a minute.',
        kept,
      ]),
    );
  },
};

export const dataGroup: Command = {
  name: 'data',
  description: 'See and delete what the bot stores about a user, or what a plugin or a server left behind.',
  subcommands: [user, plugin, guild],
};
