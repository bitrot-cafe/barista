import type { Kysely } from 'kysely';

// Guild rules (0.9.0): the plugins a guild switched off (a row means off), and who may use a command, where.
export async function up(db: Kysely<unknown>) {
  await db.schema
    .createTable('guild_plugins_off')
    .addColumn('guild_id', 'text', (c) => c.notNull())
    .addColumn('plugin_id', 'text', (c) => c.notNull())
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .addColumn('updated_by', 'text')
    .addPrimaryKeyConstraint('guild_plugins_off_pk', ['guild_id', 'plugin_id'])
    .execute();
  await db.schema
    .createTable('guild_rules')
    .addColumn('guild_id', 'text', (c) => c.notNull())
    .addColumn('target_type', 'text', (c) => c.notNull())
    .addColumn('target', 'text', (c) => c.notNull())
    .addColumn('principal_type', 'text', (c) => c.notNull())
    .addColumn('principal_id', 'text', (c) => c.notNull())
    .addColumn('effect', 'text', (c) => c.notNull())
    .addColumn('grants', 'text', (c) => c.notNull().defaultTo('[]'))
    .addColumn('updated_at', 'text', (c) => c.notNull())
    .addColumn('updated_by', 'text')
    .addPrimaryKeyConstraint('guild_rules_pk', ['guild_id', 'target_type', 'target', 'principal_type', 'principal_id'])
    .execute();
}
