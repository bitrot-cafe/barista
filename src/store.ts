import { sql } from 'kysely';
import { db, isPostgres } from './db/index.js';
import { NONE } from './db/schema.js';
import { isId } from './checks.js';

/*
 * Key/value storage for plugins, namespaced per plugin (its barista.id). Values are JSON-serializable.
 * Backed by the `kv` table, so it works the same on SQLite and Postgres.
 *
 * A plugin's store is bot-wide. store.guild(id) narrows it to one guild and store.user(id) to one user;
 * they combine (store.guild(g).user(u)). Use them rather than "guild:<id>:" or "user:<id>:" keys: the
 * guild and user are columns, so a guild's entries are one index range, and everything stored about a
 * user can be found and deleted (data.ts) whichever plugin stored it.
 */

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type Store = {
  get<T extends Json = Json>(key: string): Promise<T | undefined>;
  set(key: string, value: Json): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every entry whose key starts with `prefix` (all entries if omitted), sorted by key. */
  list<T extends Json = Json>(prefix?: string): Promise<{ key: string; value: T }[]>;
  /**
   * The same key from every user: entries stored under `.user(id)` of this store (this guild's, on a
   * `.guild(id)` store), whose key starts with `prefix`, sorted by key, then user. For leaderboards and
   * other per-player data. Not on a `.user(id)` store.
   */
  listUsers<T extends Json = Json>(prefix?: string): Promise<{ userId: string; key: string; value: T }[]>;
  /** The same store, for one guild. */
  guild(guildId: string): Store;
  /** The same store, for one user (within the current guild, if any). */
  user(userId: string): Store;
};

/** The first text after everything that starts with `prefix`, by code point; null if there's none. */
function after(prefix: string): string | null {
  const points = [...prefix].map((c) => c.codePointAt(0)!);
  while (points.at(-1) === 0x10ffff) points.pop();
  const last = points.pop();
  if (last === undefined) return null;
  return String.fromCodePoint(...points, last === 0xd7ff ? 0xe000 : last + 1); // surrogates aren't characters
}

/**
 * `key` starts with `prefix`, as a range: an index can answer it, and nothing in the prefix has a meaning of its own (LIKE's
 * case sensitivity also differs between the two). Compared by code point: SQLite does, Postgres when told to.
 */
function startsWith(prefix: string) {
  const text = Buffer.from(prefix).toString(); // half an emoji is stored as U+FFFD
  const end = after(text);
  const key = isPostgres() ? sql`key collate "C"` : sql`key`;
  return end === null ? sql<boolean>`${key} >= ${text}` : sql<boolean>`(${key} >= ${text} and ${key} < ${end})`;
}

export function createStore(namespace: string, guildId = NONE, userId = NONE): Store {
  const rows = () => db().selectFrom('kv').where('namespace', '=', namespace).where('guild_id', '=', guildId).where('user_id', '=', userId);
  return {
    async get(key) {
      const row = await rows().select('value').where('key', '=', key).executeTakeFirst();
      return row ? JSON.parse(row.value) : undefined;
    },
    async set(key, value) {
      const row = {
        namespace,
        guild_id: guildId,
        user_id: userId,
        key,
        value: JSON.stringify(value),
        updated_at: new Date().toISOString(),
      };
      await db()
        .insertInto('kv')
        .values(row)
        .onConflict((oc) =>
          oc.columns(['namespace', 'guild_id', 'user_id', 'key']).doUpdateSet({ value: row.value, updated_at: row.updated_at }),
        )
        .execute();
    },
    async delete(key) {
      await db()
        .deleteFrom('kv')
        .where('namespace', '=', namespace)
        .where('guild_id', '=', guildId)
        .where('user_id', '=', userId)
        .where('key', '=', key)
        .execute();
    },
    async list(prefix = '') {
      let query = rows().select(['key', 'value']);
      if (prefix) query = query.where(startsWith(prefix));
      return (await query.orderBy('key').execute()).map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
    },
    async listUsers(prefix = '') {
      if (userId !== NONE) throw new Error('store.listUsers: already narrowed to one user');
      let query = db()
        .selectFrom('kv')
        .select(['user_id', 'key', 'value'])
        .where('namespace', '=', namespace)
        .where('guild_id', '=', guildId)
        .where('user_id', '!=', NONE);
      if (prefix) query = query.where(startsWith(prefix));
      return (await query.orderBy('key').orderBy('user_id').execute()).map((r) => ({
        userId: r.user_id,
        key: r.key,
        value: JSON.parse(r.value),
      }));
    },
    guild(id) {
      if (!isId(id)) throw new Error(`store.guild: "${id}" isn't a guild ID`);
      return createStore(namespace, id, userId);
    },
    user(id) {
      if (!isId(id)) throw new Error(`store.user: "${id}" isn't a user ID`);
      return createStore(namespace, guildId, id);
    },
  };
}
