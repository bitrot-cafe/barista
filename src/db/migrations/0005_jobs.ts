import type { Kysely } from 'kysely';

// Scheduled jobs (0.8.0) reuse `timers` (kind = 'job'), as planned when it was made for cooldowns: the handler's
// name, the repeat rule, the job's options (maxLate, ifInterrupted, timezone; JSON), and the claim (running_at,
// with the number of runs started and not finished: interrupted ones count). One column per statement: SQLite
// adds one at a time.
export async function up(db: Kysely<unknown>) {
  await db.schema
    .alterTable('timers')
    .addColumn('name', 'text', (c) => c.notNull().defaultTo(''))
    .execute();
  await db.schema
    .alterTable('timers')
    .addColumn('repeat', 'text', (c) => c.notNull().defaultTo(''))
    .execute();
  await db.schema
    .alterTable('timers')
    .addColumn('options', 'text', (c) => c.notNull().defaultTo('{}'))
    .execute();
  await db.schema.alterTable('timers').addColumn('running_at', 'text').execute();
  await db.schema
    .alterTable('timers')
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
}
