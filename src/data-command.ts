import { recorder, who } from './admin-util.js';
import { card, type Line, sentence } from './card.js';
import { confirm } from './confirm.js';
import { DELETED_USER, deletePluginData, deleteUserData, holdsAnything, isUserId, type UserData, userData } from './data.js';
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
import { code } from './text.js';

/* `!root data`: what the bot stores about a user or under a plugin's id, and deleting it (data.ts). */

const log = createLogger('root');
const record = recorder('root');

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const each = (list: { name: string; n: number }[], one: string, many?: string) =>
  list.map((l) => `${code(l.name)}: ${n(l.n, one, many)}`).join(' · ');

/** What's stored about someone, a line per kind. */
function describe(d: UserData): Line[] {
  return [
    d.entries.length > 0 && `Plugin data${d.servers ? ` (in ${n(d.servers, 'server')})` : ''}: ${each(d.entries, 'entry', 'entries')}`,
    d.jobs.length > 0 && `Scheduled jobs: ${each(d.jobs, 'job')}`,
    d.cooldowns > 0 && n(d.cooldowns, 'stored cooldown'),
    d.rules > 0 &&
      `${n(d.rules, 'server rule')} naming them${d.denies ? `, ${d.denies} of them a deny (they get back what it kept from them)` : ''}`,
    d.auditBy + d.auditAbout > 0 && `Audit log: ${n(d.auditBy, 'entry', 'entries')} by them, ${d.auditAbout} about them`,
    d.changed > 0 && `They were the last to change ${n(d.changed, 'setting, plugin or rule', 'settings, plugins or rules')}`,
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
        `${n(gone.entries, 'entry', 'entries')} of plugin data, ${n(gone.jobs, 'job')}, ${n(gone.rules, 'server rule')}.`,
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
    const some = data.settings + data.entries + data.jobs + off + rules > 0;
    const kept = [
      file && `\`${configFileName(id)}\` stays: it can hold secrets. Delete it yourself.`,
      data.protected && `${code(id)} stays protected (\`${ctx.prefix}root plugins unprotect ${id}\`).`,
    ];
    if (!some) return ctx.reply(card('plain', [`Nothing is stored under ${code(id)}`, ...kept]));
    const lines = [
      data.settings + data.entries + data.jobs > 0 && sentence(describeData(data)),
      off > 0 && `${n(off, 'server')} switched it off.`,
      rules > 0 && `${n(rules, 'server rule')} on it.`,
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
        `${n(gone.entries, 'entry', 'entries')}, ${n(gone.settings, 'setting')}, ${n(gone.jobs, 'job')}, ${n(gone.rules, 'server rule')}.`,
        ...kept,
      ]),
    );
  },
};

export const dataGroup: Command = {
  name: 'data',
  description: 'See and delete what the bot stores about a user, or what a plugin left behind.',
  subcommands: [user, plugin],
};
