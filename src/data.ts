import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Expression, type SqlBool, sql } from 'kysely';
import { configDir } from './config.js';
import { type Db, db } from './db/index.js';
import { BY_COLUMNS, type Database, NONE } from './db/schema.js';
import { dropJobs } from './jobs.js';
import { withRulesGone } from './rules.js';
import { forgetStored } from './settings.js';

/*
 * What the database holds about a user, or under a plugin's id: counting it, and deleting it (`!root data`,
 * data-command.ts). The database goes first, in one transaction; memory (rules, settings) follows once it's committed.
 * Jobs are the exception: they leave memory first, so none starts, and is stored again, in between.
 */

/** What stands where a deleted user's name was. Never null: that means the bot did it. */
export const DELETED_USER = 'deleted user';

/** A user ID, long enough that finding it inside some text means it's that user's. */
export const isUserId = (text: string) => /^\d{15,25}$/.test(text);

/** Digits only (checked): nothing in it means anything to LIKE. */
const has = (column: string, id: string): Expression<SqlBool> => sql<SqlBool>`${sql.ref(column)} like ${`%${id}%`}`;
/** Written as "name (id)": only the last parentheses are the ID. */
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
  const about = sql<SqlBool>`(${has('target', userId)} or ${has('details', userId)})`;
  const settings = await conn.selectFrom('settings').select(['scope', 'key']).where(has('value', userId)).execute();
  const kv = await conn
    .selectFrom('kv')
    .select('namespace')
    .where('user_id', '!=', userId)
    .where(sql<SqlBool>`(${has('key', userId)} or ${has('value', userId)})`)
    .execute();
  const others = await conn
    .selectFrom('timers')
    .select('owner')
    .where('kind', '=', 'job')
    .where('user_id', '!=', userId)
    .where(sql<SqlBool>`(${has('key', userId)} or ${has('payload', userId)})`)
    .execute();
  return {
    entries: tally(entries.map((e) => e.namespace)),
    servers: new Set(entries.map((e) => e.guild_id).filter((g) => g !== NONE)).size,
    jobs: tally(jobs.map((j) => j.owner)),
    cooldowns: await count(conn, 'timers', sql<SqlBool>`user_id = ${userId}`, sql<SqlBool>`kind = 'cooldown'`),
    rules: rules.length,
    denies: rules.filter((r) => r.effect === 'deny').length,
    auditBy: await count(conn, 'audit_log', sql<SqlBool>`actor_id = ${userId}`),
    auditAbout: await count(conn, 'audit_log', about),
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
  return names.filter((_, i) => texts[i]!.includes(id));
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
          for (const c of ['target', 'details'] as const)
            await sql`update audit_log set ${sql.ref(c)} = replace(${sql.ref(c)}, ${userId}, ${DELETED_USER}) where ${has(c, userId)}`.execute(
              trx,
            );
          return {
            entries: Number(entries.numDeletedRows),
            jobs: Number(timers.numDeletedRows),
            rules: Number(rules.numDeletedRows),
          };
        }),
    );
    return { ...gone, running: jobs.running };
  } catch (error) {
    await jobs.restore();
    throw error;
  }
}

/** Delete what's stored under a plugin id. Its config file, protection and audit entries stay. The plugin must not be enabled. */
export async function deletePluginData(id: string) {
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
          return {
            entries: Number(entries.numDeletedRows),
            settings: Number(settings.numDeletedRows),
            jobs: Number(timers.numDeletedRows),
            rules: Number(rules.numDeletedRows) + Number(off.numDeletedRows),
          };
        }),
    );
    forgetStored(id);
    return gone;
  } catch (error) {
    await jobs.restore();
    throw error;
  }
}
