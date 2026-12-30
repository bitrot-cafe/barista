import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOn } from './checks.js';

/*
 * Bootstrap settings: what the bot needs before its database is open, plus anything that must never be
 * changed from chat. Read once from the environment; configure them in ../.env (see .env.example).
 * Everything else is a setting in the database (src/settings.ts), editable with !admin config.
 */

/**
 * Read an environment variable. NAME_FILE takes precedence and holds a path to a file with the value
 * (trimmed), which is how Docker/compose secrets are passed. Empty means unset.
 */
export function readEnv(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim() || undefined;
    } catch (error) {
      throw new Error(`${name}_FILE points at ${file}, which can't be read: ${(error as Error).message}`);
    }
  }
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Every environment variable the bot reads by a fixed name: bootstrap and build. A core setting's derived
 * name (BARISTA_<KEY>, settings.ts) must not be one of these, nor one of these minus `_FILE`: readEnv would
 * read BARISTA_PERMISSIONS_FILE as "the file holding BARISTA_PERMISSIONS".
 */
export const FIXED_ENV = [
  'BARISTA_TOKEN',
  'BARISTA_INSTANCE',
  'BARISTA_DATABASE_URL',
  'BARISTA_PLUGINS_DIR',
  'BARISTA_PERMISSIONS_FILE',
  'BARISTA_PREFIX',
  'BARISTA_SAFE_MODE',
  'BARISTA_AUTO_INSTALL_LOCAL_DEPS',
  'BARISTA_CONFIG_DIR',
  'BARISTA_COMMIT',
  'BARISTA_VERSION',
  'BARISTA_WATCH',
];

/** The app folder (where package.json lives), for resolving relative paths. */
export const appRoot = fileURLToPath(new URL('../', import.meta.url));

/** Bot token. Required. Secret: prefer BARISTA_TOKEN_FILE. */
export const token = readEnv('BARISTA_TOKEN') ?? '';

/** Self-hosted instance (bare hostname or URL); empty means fluxer.app. */
export const instance = readEnv('BARISTA_INSTANCE') ?? '';

/**
 * Folder of plugins, loaded at runtime. Default: plugins/ in the app folder. Always absolute: git runs in
 * other folders, so a relative path would point somewhere else for it.
 */
export const pluginsDir = resolve(readEnv('BARISTA_PLUGINS_DIR') ?? join(appRoot, 'plugins'));

/**
 * Plugin config files (config/<id>.yaml): settings that can't be set or seen from chat, and pins. Default:
 * config/ in the app folder. The bot creates files there and never edits them.
 */
export const configDir = resolve(readEnv('BARISTA_CONFIG_DIR') ?? join(appRoot, 'config'));

/**
 * Database: `sqlite:<path>` (relative to the app folder; `sqlite::memory:` for tests) or a
 * `postgres://user:pass@host:5432/db` URL. Holds a password for Postgres, so prefer BARISTA_DATABASE_URL_FILE.
 */
export const databaseUrl = readEnv('BARISTA_DATABASE_URL') ?? 'sqlite:data/barista.db';

/**
 * Safe mode: start with no plugins at all (builtins included), so one that breaks the bot can be disabled
 * from chat (`!root plugins disable <plugin>`). Plugin repos are still kept in shape; nothing of a plugin's
 * runs. On with BARISTA_SAFE_MODE=true, or for one boot after repeated crashes nobody could be blamed for
 * (crashes.ts). `safeModeReason` says which.
 */
export let safeMode = isOn(readEnv('BARISTA_SAFE_MODE'));
export let safeModeReason = safeMode ? 'BARISTA_SAFE_MODE=true' : '';

/** Turn safe mode on for this run (before plugins load). */
export function enterSafeMode(reason: string) {
  safeMode = true;
  safeModeReason = reason;
}
