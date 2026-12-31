import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Expression, type SqlBool, sql } from 'kysely';
import { isId } from './checks.js';
import { configDir } from './config.js';
import { dropCooldowns } from './cooldown.js';
import { type Db, db } from './db/index.js';
import { BY_COLUMNS, type Database, NONE } from './db/schema.js';
import { dropJobs } from './jobs.js';
import { findPluginFolders, pluginIds } from './repos.js';
import { withRulesGone } from './rules.js';
import { forgetGuildSettings, forgetStored } from './settings.js';

/*
 * What the database holds about a user, under a plugin's id, or for a guild: counting it, and deleting it (`!root data`,
 * data-command.ts). The database goes first, in one transaction; memory (rules, settings, cooldowns) follows once it's
 * committed. Jobs are the exception: they leave memory first, so none starts, and is stored again, in between.
 */

/** What stands where a deleted user's name was. Never null: that means the bot did it. */
export const DELETED_USER = 'deleted user';

/** A user ID, long enough that finding it inside some text means it's that user's. */
export const isUserId = (text: string) => /^\d{15,25}$/.test(text);

/** The ID itself, not digits inside a longer one. (SQLite has no such match, so `has` narrows it down and this decides.) */
const idIn = (id: string, flags = '') => new RegExp(`(?<!\\d)${id}(?!\\d)`, flags);

/** Digits only (checked): nothing in it means anything to LIKE. Also finds it inside a longer ID: see idIn. */
const has = (column: string, id: string): Expression<SqlBool> => sql<SqlBool>`${sql.ref(column)} like ${`%${id}%`}`;
/** Written as "name (id)" (admin-util.ts, `who`): only the last parentheses are the ID. */
const by = (column: string, id: string): Expression<SqlBool> => sql<SqlBool>`${sql.ref(column)} like ${`% (${id})`}`;

const byColumns = Object.entries(BY_COLUMNS) as [keyof Database, readonly string[]][];

async function count(conn: Db, table: keyof Database, ...where: Expression<SqlBool>[]) {
  let query = conn.selectFrom(table).select((eb) => eb.fn.countAll<number>().as('n'));
  for (const w of where) query = query.where(w);
  return Number((await query.executeTakeFirstOrThrow()).n);
}

const tally = (names: string[]) => {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts].map(([name, n]) => ({ name, n })).sort((a, b) => a.name.localeCompare(b.name));
};

/** The audit entries that name someone as what was acted on, or in their details. */
async function auditAbout(conn: Db, userId: string) {
  const rows = await conn
    .selectFrom('audit_log')
    .select(['id', 'target', 'details'])
    .where(sql<SqlBool>`(${has('target', userId)} or ${has('details', userId)})`)
    .execute();
  const named = idIn(userId);
  return rows.filter((r) => named.test(r.target) || named.test(r.details));
}

export type UserData = Awaited<ReturnType<typeof userData>>;

/** What's stored about a user, counted; `mentions` is what names them and isn't deleted. */
export async function userData(userId: string) {
  if (!isUserId(userId)) throw new Error(`"${userId}" isn't a user ID`);
  const conn = db();
  const entries = await conn.selectFrom('kv').select(['namespace', 'guild_id']).where('user_id', '=', userId).execute();
  const jobs = await conn.selectFrom('timers').select('owner').where('user_id', '=', userId).where('kind', '=', 'job').execute();
  const rules = await conn
    .selectFrom('guild_rules')
    .select(['guild_id', 'effect'])
    .where('principal_type', '=', 'user')
    .where('principal_id', '=', userId)
    .execute();
  let changed = 0;
  for (const [table, columns] of byColumns) for (const c of columns) changed += await count(conn, table, by(c, userId));
  const named = idIn(userId);
  const settings = (await conn.selectFrom('settings').select(['scope', 'key', 'value']).where(has('value', userId)).execute()).filter((s) =>
    named.test(s.value),
  );
  const kv = (
    await conn
      .selectFrom('kv')
      .select(['namespace', 'key', 'value'])
      .where('user_id', '!=', userId)
      .where(sql<SqlBool>`(${has('key', userId)} or ${has('value', userId)})`)
      .execute()
  ).filter((e) => named.test(e.key) || named.test(e.value));
  const others = (
    await conn
      .selectFrom('timers')
      .select(['owner', 'key', 'payload'])
      .where('kind', '=', 'job')
      .where('user_id', '!=', userId)
      .where(sql<SqlBool>`(${has('key', userId)} or ${has('payload', userId)})`)
      .execute()
  ).filter((j) => named.test(j.key) || named.test(j.payload));
  return {
    entries: tally(entries.map((e) => e.namespace)),
    servers: new Set(entries.map((e) => e.guild_id).filter((g) => g !== NONE)).size,
    jobs: tally(jobs.map((j) => j.owner)),
    cooldowns: await count(conn, 'timers', sql<SqlBool>`user_id = ${userId}`, sql<SqlBool>`kind = 'cooldown'`),
    rules: rules.length,
    denies: rules.filter((r) => r.effect === 'deny').length,
    auditBy: await count(conn, 'audit_log', sql<SqlBool>`actor_id = ${userId}`),
    auditAbout: (await auditAbout(conn, userId)).length,
    changed,
    mentions: {
      settings: [...new Set(settings.map((s) => `${s.scope}.${s.key}`))].sort(),
      entries: tally(kv.map((e) => e.namespace)),
      jobs: tally(others.map((j) => j.owner)),
      files: await configFilesWith(userId),
    },
  };
}

/** Config files that name an ID (a setting pinned in one isn't in the database). */
async function configFilesWith(id: string) {
  const names = (await readdir(configDir).catch(() => [])).filter((n) => n.endsWith('.yaml')).sort();
  const texts = await Promise.all(names.map((n) => readFile(join(configDir, n), 'utf8').catch(() => '')));
  return names.filter((_, i) => idIn(id).test(texts[i]!));
}

/** Whether there's anything to delete. */
export const holdsAnything = (d: UserData) =>
  d.entries.length + d.jobs.length + d.cooldowns + d.rules + d.auditBy + d.auditAbout + d.changed > 0;

/** Delete it. Returns how much there was, and whether a job of theirs was running (it finishes, and may store once more). */
export async function deleteUserData(userId: string) {
  if (!isUserId(userId)) throw new Error(`"${userId}" isn't a user ID`);
  const jobs = dropJobs((j) => j.userId === userId);
  try {
    const gone = await withRulesGone({ userId }, () =>
      db()
        .transaction()
        .execute(async (trx) => {
          const entries = await trx.deleteFrom('kv').where('user_id', '=', userId).executeTakeFirst();
          const timers = await trx.deleteFrom('timers').where('user_id', '=', userId).where('kind', '=', 'job').executeTakeFirst();
          await trx.deleteFrom('timers').where('user_id', '=', userId).execute(); // cooldowns
          const rules = await trx
            .deleteFrom('guild_rules')
            .where('principal_type', '=', 'user')
            .where('principal_id', '=', userId)
            .executeTakeFirst();
          for (const [table, columns] of byColumns)
            for (const c of columns)
              await sql`update ${sql.table(table)} set ${sql.ref(c)} = ${DELETED_USER} where ${by(c, userId)}`.execute(trx);
          await trx.updateTable('audit_log').set({ actor_id: NONE, actor: DELETED_USER }).where('actor_id', '=', userId).execute();
          for (const r of await auditAbout(trx, userId)) {
            const without = (text: string) => text.replace(idIn(userId, 'g'), DELETED_USER);
            await trx
              .updateTable('audit_log')
              .set({ target: without(r.target), details: without(r.details) })
              .where('id', '=', r.id)
              .execute();
          }
          return {
            entries: Number(entries.numDeletedRows),
            jobs: Number(timers.numDeletedRows),
            rules: Number(rules.numDeletedRows),
          };
        }),
    );
    dropCooldowns({ userId });
    return { ...gone, running: jobs.running };
  } catch (error) {
    await jobs.restore();
    throw error;
  }
}

/**
 * The paths a plugin id is or was used at. Approvals and cooldowns are stored by path: the plugin's folder, one root gave
 * the id, or, if it's gone from disk, one whose folder had the id's name (nothing else tells).
 */
async function pathsOf(id: string): Promise<string[]> {
  const [folders, ids] = await Promise.all([findPluginFolders(), pluginIds()]);
  const conn = db();
  const approved = await conn.selectFrom('plugin_approvals').select('path').execute();
  const cooled = await conn.selectFrom('timers').select('owner').distinct().where('kind', '=', 'cooldown').execute();
  const gone = [...approved.map((r) => r.path), ...cooled.map((r) => r.owner)].filter(
    (path) => !folders.some((f) => f.path === path) && !ids.has(path) && path.split('/').pop() === id,
  );
  const known = [...folders.filter((f) => f.id === id).map((f) => f.path), ...[...ids].filter(([, i]) => i === id).map(([path]) => path)];
  return [...new Set([...known, ...gone])];
}

/** What's stored by path for the plugin with this id. */
export async function pluginExtras(id: string) {
  const paths = await pathsOf(id);
  if (!paths.length) return { paths, approvals: 0, cooldowns: 0 };
  const list = sql.join(paths);
  return {
    paths,
    approvals: await count(db(), 'plugin_approvals', sql<SqlBool>`path in (${list})`),
    cooldowns: await count(db(), 'timers', sql<SqlBool>`kind = 'cooldown'`, sql<SqlBool>`owner in (${list})`),
  };
}

/** Delete what's stored under a plugin id. Its config file, protection and audit entries stay. The plugin must not be enabled. */
export async function deletePluginData(id: string) {
  const paths = await pathsOf(id);
  const jobs = dropJobs((j) => j.owner === id);
  try {
    const gone = await withRulesGone({ pluginId: id }, () =>
      db()
        .transaction()
        .execute(async (trx) => {
          const entries = await trx.deleteFrom('kv').where('namespace', '=', id).executeTakeFirst();
          const settings = await trx.deleteFrom('settings').where('scope', '=', id).executeTakeFirst();
          const timers = await trx.deleteFrom('timers').where('kind', '=', 'job').where('owner', '=', id).executeTakeFirst();
          const off = await trx.deleteFrom('guild_plugins_off').where('plugin_id', '=', id).executeTakeFirst();
          const rules = await trx.deleteFrom('guild_rules').where('target_type', '=', 'plugin').where('target', '=', id).executeTakeFirst();
          let approvals = 0;
          let cooldowns = 0;
          for (const path of paths) {
            approvals += Number((await trx.deleteFrom('plugin_approvals').where('path', '=', path).executeTakeFirst()).numDeletedRows);
            const timers = trx.deleteFrom('timers').where('kind', '=', 'cooldown').where('owner', '=', path);
            cooldowns += Number((await timers.executeTakeFirst()).numDeletedRows);
          }
          return {
            entries: Number(entries.numDeletedRows),
            settings: Number(settings.numDeletedRows),
            jobs: Number(timers.numDeletedRows),
            rules: Number(rules.numDeletedRows) + Number(off.numDeletedRows),
            cooldowns,
            approvals,
          };
        }),
    );
    forgetStored(id);
    dropCooldowns({ owners: paths });
    return gone;
  } catch (error) {
    await jobs.restore();
    throw error;
  }
}

export type GuildData = Awaited<ReturnType<typeof guildData>>;

/** What's stored for a guild, counted. `guild`: its row, if the bot is or was in it. `audit` stays. */
export async function guildData(guildId: string) {
  const conn = db();
  const here = sql<SqlBool>`guild_id = ${guildId}`;
  const entries = await conn.selectFrom('kv').select(['namespace', 'user_id']).where('guild_id', '=', guildId).execute();
  const jobs = await conn.selectFrom('timers').select('owner').where('guild_id', '=', guildId).where('kind', '=', 'job').execute();
  return {
    guild: await conn.selectFrom('guilds').selectAll().where('guild_id', '=', guildId).executeTakeFirst(),
    settings: await count(conn, 'settings', here),
    entries: tally(entries.map((e) => e.namespace)),
    users: new Set(entries.map((e) => e.user_id).filter((u) => u !== NONE)).size,
    jobs: tally(jobs.map((j) => j.owner)),
    cooldowns: await count(conn, 'timers', here, sql<SqlBool>`kind = 'cooldown'`),
    rules: await count(conn, 'guild_rules', here),
    off: await count(conn, 'guild_plugins_off', here),
    audit: await count(conn, 'audit_log', here),
  };
}

/** Delete it, and that the bot was there. Audit entries stay. The bot must not be in the guild. */
export async function deleteGuildData(guildId: string) {
  if (!isId(guildId)) throw new Error(`"${guildId}" isn't a server ID`); // '' is everything bot-wide
  const jobs = dropJobs((j) => j.guildId === guildId);
  try {
    const gone = await withRulesGone({ guildId }, () =>
      db()
        .transaction()
        .execute(async (trx) => {
          const entries = await trx.deleteFrom('kv').where('guild_id', '=', guildId).executeTakeFirst();
          const settings = await trx.deleteFrom('settings').where('guild_id', '=', guildId).executeTakeFirst();
          const timers = await trx.deleteFrom('timers').where('guild_id', '=', guildId).where('kind', '=', 'job').executeTakeFirst();
          await trx.deleteFrom('timers').where('guild_id', '=', guildId).execute(); // cooldowns
          const off = await trx.deleteFrom('guild_plugins_off').where('guild_id', '=', guildId).executeTakeFirst();
          const rules = await trx.deleteFrom('guild_rules').where('guild_id', '=', guildId).executeTakeFirst();
          await trx.deleteFrom('guilds').where('guild_id', '=', guildId).execute();
          return {
            entries: Number(entries.numDeletedRows),
            settings: Number(settings.numDeletedRows),
            jobs: Number(timers.numDeletedRows),
            rules: Number(rules.numDeletedRows) + Number(off.numDeletedRows),
          };
        }),
    );
    forgetGuildSettings(guildId);
    dropCooldowns({ guildId });
    return { ...gone, running: jobs.running };
  } catch (error) {
    await jobs.restore();
    throw error;
  }
}
