import type { Kysely } from 'kysely';

// Deleting a user's data (0.13.0): `timers` says which user a job or a cooldown is about, so theirs can be found.
// Stored cooldowns had it in their key only (`cooldown:u:<id>:<command>`).
type Timers = { timers: { key: string; kind: string; user_id: string } };

export async function up(db: Kysely<Timers>) {
  await db.schema
    .alterTable('timers')
    .addColumn('user_id', 'text', (c) => c.notNull().defaultTo(''))
    .execute();
  for (const { key } of await db.selectFrom('timers').select('key').where('kind', '=', 'cooldown').execute()) {
    const user = /^cooldown:u:(\d+):/.exec(key)?.[1];
    if (user) await db.updateTable('timers').set({ user_id: user }).where('key', '=', key).execute();
  }
}
