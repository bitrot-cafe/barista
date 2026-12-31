import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { who } from './admin-util.js';
import { audit } from './audit.js';
import { code, plural } from './text.js';
import { readEnv } from './config.js';
import { db } from './db/index.js';
import { createLogger } from './logger.js';
import { oddSpecs, oddSpecsReason, PACKAGE, TARBALL } from './plugin-meta.js';
import { runCommand } from './exec.js';
import type { PluginFolder } from './repos.js';
import { isOn, isObject as isPlainObject } from './checks.js';

/*
 * Plugin dependencies. Nothing is installed without root's approval:
 *
 * - A plugin with dependencies must ship a package-lock.json. What root approves is that exact lockfile
 *   plus the install scripts allowed to run (one sha256 of both), recorded per plugin path in
 *   plugin_approvals; a change to either is asked about again.
 * - Git dependencies and folders are refused: npm runs their `prepare` script even with --ignore-scripts. The lockfile is
 *   the plugin's word, and may be written by hand, so every entry is checked, and anything that makes npm look elsewhere
 *   (a link, a workspace, a shrinkwrap, a spec that doesn't match its entry) is refused. npm is also given a shell that
 *   runs nothing (`install`), in case one gets past that.
 * - Installs run with install scripts off (`npm ci --ignore-scripts`). Packages the plugin lists in
 *   "barista": { "allowScripts": [...] } then get their scripts run (`npm rebuild <pkg>`); nothing else does.
 * - A marker in node_modules records the lockfile hash last installed, so a start with nothing changed
 *   installs nothing, and a rebuilt clone (no node_modules) reinstalls without asking again.
 *
 * Limit: this narrows what runs at approval. A dependency's own code still runs inside the bot when the
 * plugin loads, with the bot's token and database: approving is trusting it.
 */

const log = createLogger('deps');
const MARKER = '.barista-installed';

/** What a plugin's lockfile says it installs. */
export type DepsInfo = {
  /** What's approved: sha256 of the lockfile and the allowed install scripts together. */
  lockHash: string;
  /** Direct dependencies, with the locked versions. */
  direct: { name: string; version: string }[];
  /** Every package installed (production only). */
  total: number;
  /** Packages that have install scripts. */
  scripts: string[];
  /** Of those, the ones the plugin allows to run. */
  allowed: string[];
  /** Packages not downloaded from the npm registry: "name (host)". */
  elsewhere: string[];
};

const REGISTRY = 'https://registry.npmjs.org/';
/** `resolved` values npm fetches with git: only used to word the refusal (see fetchable in parseLock). */
const GIT = /^(git\+|git:|ssh:|github:|gitlab:|bitbucket:|gist:)/i;
/** A package version as a lockfile gives it (semver, with any pre-release / build part), or "?" if missing. */
const VERSION = /^(\?|[\w.+-]{1,64})$/;

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
// biome-ignore lint/suspicious/noExplicitAny: lockfile JSON is untyped; every field used is checked where it's read.
type Loose = Record<string, any>;
const isObject = (v: unknown): v is Loose => isPlainObject(v);

/** Where a lockfile puts a package: `node_modules/a`, `node_modules/@x/a/node_modules/b`. */
const PLACE = /^node_modules\/(@[^/]+\/)?[^/]+(\/node_modules\/(@[^/]+\/)?[^/]+)*$/;
const nameOf = (key: string) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
/** Text out of a lockfile, for a refusal: quoted, and not all of it. */
const quoted = (list: string[]) =>
  list
    .slice(0, 5)
    .map((n) => JSON.stringify(n.slice(0, 100)))
    .join(', ');

/** npm would install from it instead of package-lock.json (the one root approves). */
export const SHRINKWRAP = 'npm-shrinkwrap.json';
export const shrinkwrapProblem = `it has an ${SHRINKWRAP}, which npm would use instead of package-lock.json: rename it to package-lock.json`;

/**
 * Packages marked `dev` that a production install needs all the same, from `wanted` (the plugin's own dependencies) on:
 * npm may install them, and they wouldn't have been counted.
 */
function falselyDev(packages: Loose, wanted: string[]): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const names = (p: Loose, field: string) => (isObject(p[field]) ? Object.keys(p[field]) : []);
  const queue = wanted.map((name) => ({ from: '', name }));
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { name } = next;
    // As Node finds it: in the package's own node_modules, else in each one above it.
    let from = next.from;
    let key = `${from ? `${from}/` : ''}node_modules/${name}`;
    while (from && !Object.hasOwn(packages, key)) {
      from = from.slice(0, Math.max(from.lastIndexOf('/node_modules/'), 0));
      key = `${from ? `${from}/` : ''}node_modules/${name}`;
    }
    if (seen.has(key) || !Object.hasOwn(packages, key)) continue;
    seen.add(key);
    const p = packages[key] as Loose;
    if (p.dev) found.add(name);
    const optional = isObject(p.peerDependenciesMeta) ? p.peerDependenciesMeta : {};
    const peers = names(p, 'peerDependencies').filter((n) => !(isObject(optional[n]) && optional[n].optional));
    for (const n of [...names(p, 'dependencies'), ...names(p, 'optionalDependencies'), ...peers]) queue.push({ from: key, name: n });
  }
  return [...found];
}

/**
 * Read a lockfile's text (v2 or v3, npm 7+). From the plugin's package.json: `allowScripts`, and `wanted`, the names of
 * its dependencies (npm goes by those, not by the lockfile's copy). Throws a readable reason if it can't be used.
 */
export function parseLock(lockText: string, allowScripts: string[] = [], wanted: string[] = []): DepsInfo {
  let lock: unknown;
  try {
    lock = JSON.parse(lockText);
  } catch {
    throw new Error("package-lock.json isn't valid JSON");
  }
  if (!isObject(lock) || !isObject(lock.packages) || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3)) {
    throw new Error(
      "package-lock.json is too old, or of a kind that isn't known (needs lockfileVersion 2 or 3: run npm install with npm 7+)",
    );
  }
  const packages = lock.packages as Loose;
  // Every entry but the plugin's own ('') is checked, development ones too.
  const entries = Object.entries(packages).filter(([key]) => key !== '') as [string, Loose][];
  const unreadable = Object.entries(packages).filter(([, p]) => !isObject(p));
  if (unreadable.length) throw new Error(`package-lock.json has unreadable entries: ${quoted(unreadable.map(([key]) => key))}`);
  // A link's target is an entry of its own, outside node_modules, with its own packages under it.
  const linked = entries.filter(([key, p]) => p.link || !PLACE.test(key));
  if (linked.length)
    throw new Error(`linked folders and workspaces aren't supported as dependencies: ${quoted(linked.map(([key]) => key))}`);
  const root: Loose = packages[''] ?? {};
  const prod = entries.filter(([, p]) => !p.dev);
  const rootDeps = [...new Set([...(isObject(root.dependencies) ? Object.keys(root.dependencies) : []), ...wanted])];
  // Names end up in prompts: refuse anything that isn't one.
  const badNames = [...rootDeps, ...entries.flatMap(([key, p]) => [nameOf(key), ...(p.name === undefined ? [] : [String(p.name)])])].filter(
    (n) => !PACKAGE.test(n),
  );
  if (badNames.length) throw new Error(`package-lock.json has invalid package names: ${quoted(badNames)}`);
  // Only what's known safe: a tarball over https with an integrity hash (what the registry gives), a local
  // tarball (file:), or a package bundled inside its parent's tarball (so not one right under the plugin, which npm
  // downloads whatever `inBundle` says). Anything else (git, a folder, a missing `resolved`, which makes npm fall back to
  // package.json's spec) can make npm run scripts on install.
  const fetchable = (key: string, p: Loose) =>
    p.resolved === undefined
      ? p.inBundle === true && key !== `node_modules/${nameOf(key)}` && VERSION.test(String(p.version ?? '?'))
      : typeof p.resolved === 'string' &&
        ((p.resolved.startsWith('https://') && typeof p.integrity === 'string' && p.integrity !== '') ||
          (p.resolved.startsWith('file:') && TARBALL.test(p.resolved)));
  const unsafe = entries.filter(([key, p]) => !fetchable(key, p));
  if (unsafe.length) {
    const names = [...new Set(unsafe.map(([key]) => nameOf(key)))];
    const git = unsafe.some(([, p]) => GIT.test(String(p.resolved ?? '').trim()));
    throw new Error(
      `${git ? "git dependencies aren't supported (npm runs their scripts on install)" : 'every package must come from an https tarball with an integrity hash'}: ${names.slice(0, 10).join(', ')}`,
    );
  }
  // npm goes by what a package asks for: git or a folder is fetched as that, whatever the entry for it says.
  const odd = [root, ...entries.map(([, p]) => p)].flatMap(oddSpecs);
  if (odd.length) throw new Error(oddSpecsReason(odd));
  const shrunk = entries.filter(([, p]) => p.hasShrinkwrap);
  if (shrunk.length)
    throw new Error(
      `packages with their own ${SHRINKWRAP} aren't supported (npm installs what it says, unseen): ${shrunk
        .slice(0, 10)
        .map(([key]) => nameOf(key))
        .join(', ')}`,
    );
  const needed = falselyDev(packages, rootDeps);
  if (needed.length)
    throw new Error(
      `package-lock.json marks ${needed.slice(0, 10).join(', ')} as only for development, but the plugin needs it: run npm install`,
    );
  const scripts = [...new Set(prod.filter(([, p]) => p.hasInstallScript).map(([key]) => nameOf(key)))].sort();
  const allowed = scripts.filter((s) => allowScripts.includes(s));
  // Versions are shown to root in the approval prompt: refuse anything that isn't one.
  const badVersions = rootDeps.filter((n) => !VERSION.test(String(packages[`node_modules/${n}`]?.version ?? '?')));
  if (badVersions.length) throw new Error(`package-lock.json has invalid versions for: ${badVersions.slice(0, 5).join(', ')}`);
  const elsewhere = prod
    .filter(([, p]) => typeof p.resolved === 'string' && !p.resolved.startsWith(REGISTRY))
    .map(([key, p]) => {
      let from = String(p.resolved);
      try {
        from = new URL(from).host || from;
      } catch {}
      return `${nameOf(key)} (${from})`;
    });
  return {
    // Trimmed: the update preview reads the lockfile through git (runCommand trims its output), the loader
    // from disk (with the final newline). Both must give the same identity.
    lockHash: hash(`${lockText.trim()}\u0000allowScripts:${allowed.join(',')}`),
    direct: [...rootDeps].sort().map((name) => ({ name, version: String(packages[`node_modules/${name}`]?.version ?? '?') })),
    total: prod.length,
    scripts,
    allowed,
    elsewhere: [...new Set(elsewhere)].sort(),
  };
}

/**
 * A plugin's dependency state:
 * - none: nothing to install;
 * - ready: approved and installed;
 * - install: approved, but not installed (or not this lockfile): install without asking;
 * - approve: this lockfile hasn't been approved;
 * - problem: can't be installed at all (no lockfile, unreadable lockfile).
 */
export type DepsState =
  | { state: 'none' }
  | { state: 'ready' | 'install' | 'approve'; info: DepsInfo }
  | { state: 'problem'; problem: string };

export async function depsState(p: PluginFolder): Promise<DepsState> {
  if (!p.meta?.hasDependencies) return { state: 'none' };
  const text = await readFile(join(p.dir, 'package-lock.json'), 'utf8').catch(() => null);
  if (text === null)
    return { state: 'problem', problem: 'it has dependencies but no package-lock.json (dependencies are installed only from a lockfile)' };
  // Any kind of file, a dangling link too.
  if (await lstat(join(p.dir, SHRINKWRAP)).catch(() => null)) return { state: 'problem', problem: shrinkwrapProblem };
  let info: DepsInfo;
  try {
    info = parseLock(text, p.meta.allowScripts, p.meta.dependencies);
  } catch (error) {
    return { state: 'problem', problem: (error as Error).message };
  }
  if (!(await isApproved(p.path, info.lockHash))) return { state: 'approve', info };
  const installed = await readFile(join(p.dir, 'node_modules', MARKER), 'utf8').catch(() => '');
  return { state: installed.trim() === info.lockHash ? 'ready' : 'install', info };
}

export async function isApproved(path: string, lockHash: string) {
  const row = await db().selectFrom('plugin_approvals').select('lock_hash').where('path', '=', path).executeTakeFirst();
  return row?.lock_hash === lockHash;
}

/** Record an approval of a plugin's lockfile (replacing any earlier one). Commands use approveDeps. */
export async function approve(path: string, lockHash: string, by: string) {
  const at = new Date().toISOString();
  await db()
    .insertInto('plugin_approvals')
    .values({ path, lock_hash: lockHash, approved_at: at, approved_by: by })
    .onConflict((oc) => oc.column('path').doUpdateSet({ lock_hash: lockHash, approved_at: at, approved_by: by }))
    .execute();
}

/**
 * Approve a plugin's dependencies, recorded and logged. `by`: the root who did, or the setting that did it by itself. `note`
 * goes in the log line.
 */
export async function approveDeps(path: string, info: DepsInfo, by: { id: string; username: string } | string, note = '') {
  const person = typeof by === 'string' ? null : by;
  const name = person ? who({ user: person }) : (by as string);
  await approve(path, info.lockHash, name);
  await audit(person ? 'root' : 'core', {
    action: 'plugin.approve',
    ...(person && { actor: person }),
    target: path,
    details: { ...(person ? {} : { by: name }), lockHash: info.lockHash, packages: info.total, scripts: info.allowed },
  });
  log.notice(`Dependencies of ${path} approved by ${name}${note && ` (${note})`}`);
}

/**
 * What `npm ci` runs with. --ignore-scripts doesn't cover the `prepare` script of a git or folder dependency: the shell that
 * runs nothing does, and makes the install fail. --include: over one in the plugin's .npmrc, which would undo --omit.
 */
const CI = ['ci', '--ignore-scripts', '--script-shell=/bin/false', '--omit=dev', '--include=prod', '--no-audit', '--no-fund'];

/** Install an approved plugin's dependencies: scripts off, then only the allowed ones' scripts. */
export async function install(p: PluginFolder, info: DepsInfo) {
  await runCommand('npm', [...CI, '--loglevel=error'], p.dir, { timeoutMs: 300_000 });
  if (info.allowed.length) await runCommand('npm', ['rebuild', ...info.allowed, '--loglevel=error'], p.dir, { timeoutMs: 300_000 });
  await writeFile(join(p.dir, 'node_modules', MARKER), `${info.lockHash}\n`);
  log.info(
    `Installed dependencies for ${p.path} (${info.total} packages${info.allowed.length ? `; ran install scripts for ${info.allowed.join(', ')}` : ''})`,
  );
}

/** Local plugins' dependencies are approved automatically (BARISTA_AUTO_INSTALL_LOCAL_DEPS=true): you wrote them. */
export const autoApproveLocal = () => isOn(readEnv('BARISTA_AUTO_INSTALL_LOCAL_DEPS'));

/** `items` joined, as many as fit in `max` characters, then how many more. */
function some(items: string[], max: number) {
  let n = 0;
  for (let length = 0; n < items.length && length + items[n]!.length + 2 <= max; n++) length += items[n]!.length + 2;
  return [...items.slice(0, n), ...(n < items.length ? [`and ${items.length - n} more`] : [])].join(', ');
}

/**
 * What root is asked to approve, for a prompt. What runs comes first and is never cut here; the lists that only
 * inform are. The prompt itself must still check that it all fits.
 */
export function describeDeps(path: string, info: DepsInfo) {
  const notRun = info.scripts.filter((s) => !info.allowed.includes(s));
  return [
    `**Dependencies of \`${path}\`** · ${plural(info.total, 'package')} in total`,
    info.allowed.length ? `⚠️ Install scripts that **will run**: ${info.allowed.map((s) => `\`${s}\``).join(', ')}` : '',
    info.elsewhere.length
      ? `⚠️ Not from the npm registry: ${some(
          info.elsewhere.map((s) => code(s, 100)),
          1000,
        )}`
      : '',
    some(
      info.direct.map((d) => code(`${d.name}@${d.version}`)),
      1000,
    ) || '—',
    notRun.length
      ? `Install scripts that won't run (not in its allowScripts): ${some(
          notRun.map((s) => `\`${s}\``),
          300,
        )}`
      : '',
    `They run inside the bot, with its token and data. Approve only code you trust.`,
  ]
    .filter(Boolean)
    .join('\n');
}
