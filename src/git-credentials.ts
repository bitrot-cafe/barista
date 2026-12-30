import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from './config.js';
import { createLogger } from './logger.js';

/*
 * Logins for plugin repos that need one: config/git-credentials, a line each, `https://user:token@host` (any repo there)
 * or `https://user:token@host/owner/repo` (that one, before its host's). Written by hand, read when it's needed, never
 * shown.
 *
 * Git gets a login through the environment of the one command that needs it, from a helper limited to the repo's URL:
 * git asks it only once a server wants a login, and not at all for another URL (a redirect's, say).
 */

export const CREDENTIALS_FILE = 'config/git-credentials';
const file = () => join(configDir, 'git-credentials');
const log = createLogger('git');

export type Login = { line: number; host: string; path: string; user: string; password: string };

/** Paths compared without `.git`, slashes at the ends, or case (GitHub and Forgejo ignore it too). */
const plainPath = (path: string) =>
  path
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();

/** The file's logins, and the numbers of the lines that aren't one. */
export function parseLogins(text: string): { logins: Login[]; bad: number[] } {
  const logins: Login[] = [];
  const bad: number[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    try {
      const url = new URL(line);
      const [user, password] = [decodeURIComponent(url.username), decodeURIComponent(url.password)];
      // A line break would end the answer to git early.
      if (url.protocol !== 'https:' || !user || !password || url.search || url.hash || /[\r\n\0]/.test(user + password)) throw new Error();
      logins.push({ line: i + 1, host: url.host, path: plainPath(url.pathname), user, password });
    } catch {
      bad.push(i + 1); // the text may hold a token: only its number is told
    }
  }
  return { logins, bad };
}

/** The login for a repo: its own line, else its host's (URL drops `:443`, which is https without a port). */
export function pickLogin(logins: Login[], repoUrl: string): Login | null {
  const url = URL.canParse(repoUrl) ? new URL(repoUrl) : null; // (a path, in the tests)
  if (url?.protocol !== 'https:') return null;
  const here = logins.filter((l) => l.host === url.host);
  return here.find((l) => l.path && l.path === plainPath(url.pathname)) ?? here.find((l) => !l.path) ?? null;
}

/** Warnings given, so each is told once until the file changes. */
const told = new Set<string>();
const warnOnce = (key: string, message: string) => {
  if (told.has(key)) return;
  told.add(key);
  log.warn(message);
};

/** Look up a repo's login. A file that can't be read counts as empty: public repos go on working. */
export async function loginFor(repoUrl: string): Promise<Login | null> {
  let text: string;
  try {
    const { mode, mtimeMs } = await stat(file());
    if (mode & 0o044)
      warnOnce(
        `mode ${mtimeMs}`,
        `${CREDENTIALS_FILE} can be read by ${mode & 0o004 ? 'every user of the machine' : 'other users of the machine (its group)'}: chmod 600 it`,
      );
    text = await readFile(file(), 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT')
      warnOnce(`read ${code}`, `Can't read ${CREDENTIALS_FILE} (${code}): plugin repos that need a login won't update`);
    return null;
  }
  const { logins, bad } = parseLogins(text);
  if (bad.length)
    warnOnce(
      `bad ${bad.join()}`,
      `${CREDENTIALS_FILE}: line ${bad.join(', ')} isn't https://user:token@host[/owner/repo] (special characters percent-encoded); ignored`,
    );
  return pickLogin(logins, repoUrl);
}

/** What git runs to ask for the login (by /bin/sh). It answers `get` only: after a refusal git also says `erase`. */
const HELPER = `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' "$BARISTA_GIT_USER" "$BARISTA_GIT_PASSWORD"; }; f`;

/** The environment for a git command that goes to `url`: no helper of the machine's, and ours for exactly that URL. */
export function gitEnv(url: string, login: Pick<Login, 'user' | 'password'> | null): Record<string, string> {
  // Git compares the URL without the slashes at its end, but with `.git` as it was given.
  const scope = url.replace(/\/+$/, '');
  return {
    LC_ALL: 'C', // its errors in English: explain() reads them
    GIT_CONFIG_COUNT: login ? '2' : '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    ...(login && {
      GIT_CONFIG_KEY_1: `credential.${scope}.helper`,
      GIT_CONFIG_VALUE_1: HELPER,
      BARISTA_GIT_USER: login.user,
      BARISTA_GIT_PASSWORD: login.password,
    }),
  };
}

/** Git's error, in terms of the file, if it's about the login. */
export function explain(message: string, url: string, login: Pick<Login, 'line'> | null): string {
  if (!URL.canParse(url)) return message;
  const { host } = new URL(url);
  if (login) {
    const where = `\`${CREDENTIALS_FILE}\` (line ${login.line})`;
    if (/Authentication failed/i.test(message)) return `${host} refused the login in ${where}, or it can't read this repo`;
    if (/repository ('[^']*' )?not found|error: 403|access denied/i.test(message))
      return `${host} says there's no such repo, or the login in ${where} isn't allowed to read it`;
  } else if (/could not read Username|Authentication failed/i.test(message))
    return `${host} wants a login for this repo (or there's no such repo). Add one to \`${CREDENTIALS_FILE}\``;
  return message;
}
