/*
 * Table types. Keep them portable (SQLite and Postgres): text and integer columns, JSON stored as text,
 * timestamps as ISO-8601 text (which sorts correctly). Add tables with a new migration, never by editing
 * a shipped one.
 *
 * `guild_id` and `user_id` are '' when a row isn't about a guild / user, and an ID when it is. They're
 * never NULL: NULLs aren't equal in a primary key or ON CONFLICT on either backend.
 */

import type { ColumnType } from 'kysely';

export const NONE = '';

export type SettingsTable = {
  guild_id: string;
  /** "core", or a plugin's id (barista.id). */
  scope: string;
  key: string;
  /** JSON-encoded value. */
  value: string;
  updated_at: string;
  /** Who changed it, e.g. "alice (1234567890123456789)". */
  updated_by: string | null;
};

export type KvTable = {
  /** A plugin's id (barista.id). */
  namespace: string;
  guild_id: string;
  /** The user the entry is about, so "everything about this user" can be found and deleted. */
  user_id: string;
  key: string;
  /** JSON-encoded value. */
  value: string;
  updated_at: string;
};

/** Who did what: settings changes, plugin management, and anything plugins record with bot.audit. */
export type AuditLogTable = {
  /** Random; order by `at`. */
  id: string;
  at: string;
  /** The guild it happened in or affects; '' for bot-wide actions. */
  guild_id: string;
  /** Who did it ('' for the bot itself), and their name at the time. */
  actor_id: string;
  actor: string;
  /** "core", "admin", "root", or a plugin's id (barista.id). */
  source: string;
  /** e.g. "setting.set", "plugin.enable". */
  action: string;
  /** What it was done to, e.g. "core.status", "gh-bitrotcafe-baristaplugins/whoami", a user ID. */
  target: string;
  /** JSON object with anything else worth keeping. */
  details: string;
};

/** Guilds the bot is or was in. Per-guild data without a current guild here is orphaned. */
export type GuildsTable = {
  guild_id: string;
  name: string;
  joined_at: string;
  /** '' while the bot is in it. */
  left_at: string;
  updated_at: string;
};

/**
 * Things due at a time that must survive restarts: long cooldowns (kind "cooldown", cooldown.ts), and plugins' scheduled
 * jobs (kind "job", jobs.ts; 0005 added their columns: the repeat rule, the claim, ...).
 */
export type TimersTable = {
  key: string;
  /** 'cooldown' or 'job'. */
  kind: string;
  /**
   * Whose it is. Cooldowns: "core" or the plugin's **path** (the command's origin). Jobs: the plugin's **id**
   * (they follow `!root plugins id`, like its store). Read it with `kind`.
   */
  owner: string;
  guild_id: string;
  /** The user it's about (0007), '' if none: deleting their data deletes it. */
  user_id: ColumnType<string, string | undefined, string>;
  due_at: string;
  /** JSON object. */
  payload: string;
  /** Jobs (0005): the handler's name. */
  name: ColumnType<string, string | undefined, string>;
  /** Jobs: '' (once), `every:<ms>` or `cron:<expression>`. */
  repeat: ColumnType<string, string | undefined, string>;
  /** Jobs: JSON { maxLate (null: no limit), ifInterrupted, timezone? }. */
  options: ColumnType<string, string | undefined, string>;
  /** Jobs: when the current run started (null: not running). Set at startup: that run was cut off. */
  running_at: ColumnType<string | null, string | null | undefined, string | null>;
  /** Jobs: runs started and not finished (reset when one finishes): interrupted runs. */
  attempts: ColumnType<number, number | undefined, number>;
};

/**
 * Plugin repos the bot manages (0002). The clone in plugins/repos/<name> is disposable: it's rebuilt from
 * this row whenever it's missing, modified or on another commit.
 */
export type PluginReposTable = {
  name: string;
  url: string;
  /** Branch or tag followed by `!root plugins update`; '' for the remote's default branch. */
  ref: string;
  /** The commit root reviewed (on add or update): what's checked out. */
  commit: string;
  updated_at: string;
  updated_by: string | null;
};

/** The allowlist (0002): plugin paths that load ("builtin/ping", "local/mine", "gh-bitrotcafe-baristaplugins/whoami"). */
export type PluginsEnabledTable = {
  path: string;
  enabled_at: string;
  enabled_by: string | null;
  /** Set while an admin has it stopped (0003): enabled, but not loaded at startup. */
  stopped_at: string | null;
  /** Who stopped it last; it's stopped only while stopped_at is set. */
  stopped_by: string | null;
};

/** Plugins root protected (0003), by id (barista.id): only root may start, stop or configure them. */
export type PluginsProtectedTable = {
  id: string;
  protected_at: string;
  protected_by: string | null;
};

/** Custom plugin ids (0004): the id in use for a plugin (by path) instead of the one it declares. */
export type PluginIdsTable = {
  path: string;
  id: string;
  set_at: string;
  set_by: string | null;
};

/** Dependency installs root approved (0002): asked again only when the plugin's lockfile changes. */
export type PluginApprovalsTable = {
  path: string;
  /** sha256 of the plugin's package-lock.json and the install scripts it allows (deps.ts). */
  lock_hash: string;
  approved_at: string;
  approved_by: string | null;
};

/** Plugins a guild switched off (0006), by id (barista.id). A row means off. */
export type GuildPluginsOffTable = {
  guild_id: string;
  plugin_id: string;
  updated_at: string;
  updated_by: string | null;
};

/** A guild's rules on who may use a command or a plugin, and where (0006, rules.ts). */
export type GuildRulesTable = {
  guild_id: string;
  target_type: 'command' | 'plugin';
  /** A command's full name, or a plugin's id. */
  target: string;
  principal_type: 'user' | 'role' | 'everyone' | 'channel' | 'category' | 'everywhere';
  /** '' for everyone and everywhere. */
  principal_id: string;
  effect: 'allow' | 'deny';
  /** JSON list: the permissions a user or role allow lifts. */
  grants: string;
  updated_at: string;
  updated_by: string | null;
};

export type Database = {
  settings: SettingsTable;
  kv: KvTable;
  audit_log: AuditLogTable;
  guilds: GuildsTable;
  timers: TimersTable;
  plugin_repos: PluginReposTable;
  plugins_enabled: PluginsEnabledTable;
  plugin_approvals: PluginApprovalsTable;
  plugins_protected: PluginsProtectedTable;
  plugin_ids: PluginIdsTable;
  guild_plugins_off: GuildPluginsOffTable;
  guild_rules: GuildRulesTable;
};

/** Every column that says who did something, as "name (id)" (null: the bot): deleting a user's data clears them from it (data.ts). */
export const BY_COLUMNS = {
  // The first three in the order removeRepo writes them (repos.ts), so the two can't deadlock.
  plugin_repos: ['updated_by'],
  plugins_enabled: ['enabled_by', 'stopped_by'],
  plugin_approvals: ['approved_by'],
  settings: ['updated_by'],
  plugins_protected: ['protected_by'],
  plugin_ids: ['set_by'],
  guild_plugins_off: ['updated_by'],
  guild_rules: ['updated_by'],
} as const satisfies { [T in keyof Database]?: readonly (keyof Database[T])[] };

/** Tables holding data (copied by db:copy), in dependency order. */
export const DATA_TABLES = [
  'settings',
  'kv',
  'audit_log',
  'guilds',
  'timers',
  'plugin_repos',
  'plugins_enabled',
  'plugin_approvals',
  'plugins_protected',
  'plugin_ids',
  'guild_plugins_off',
  'guild_rules',
] as const satisfies readonly (keyof Database)[];
