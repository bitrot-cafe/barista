import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.js';

// Nothing here touches BARISTA_PLUGINS_DIR, but point it at scratch anyway (see repos.test.ts).
const root = await mkdtemp(join(tmpdir(), 'barista-deps-'));
process.env.BARISTA_PLUGINS_DIR = root;
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { approveDeps, depsState, describeDeps, install, isApproved, parseLock } = await import('../src/deps.js');
const { recentAudit } = await import('../src/audit.js');
const { parseMeta } = await import('../src/plugin-meta.js');

let db: Db;
before(async () => {
  db = openDb('sqlite::memory:');
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});

/** A registry entry, as npm writes it. */
const reg = (name: string, version: string, extra: object = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
  integrity: 'sha512-AAAA',
  ...extra,
});
const LOCK = JSON.stringify({
  name: 'p',
  lockfileVersion: 3,
  packages: {
    '': { name: 'p', dependencies: { sharp: '^0.35.5', tiny: '^1' }, devDependencies: { typescript: '^5' } },
    'node_modules/sharp': reg('sharp', '0.35.5', { hasInstallScript: true }),
    'node_modules/@img/sharp-linux-x64': reg('@img/sharp-linux-x64', '0.35.5', { optional: true }),
    'node_modules/tiny': reg('tiny', '1.0.2'),
    'node_modules/tiny/node_modules/evil': reg('evil', '6.6.6', { hasInstallScript: true }),
    'node_modules/tiny/node_modules/bundled': { version: '1.0.0', inBundle: true },
    'node_modules/typescript': reg('typescript', '5.0.0', { dev: true, hasInstallScript: true }),
  },
});

test('lockfile: direct dependencies, production package count, and which install scripts run', () => {
  const info = parseLock(LOCK, ['sharp']);
  assert.deepEqual(info.direct, [
    { name: 'sharp', version: '0.35.5' },
    { name: 'tiny', version: '1.0.2' },
  ]);
  assert.equal(info.total, 5); // dev packages don't count
  assert.deepEqual(info.scripts, ['evil', 'sharp']); // nested ones count; dev ones don't install
  assert.deepEqual(info.allowed, ['sharp']);
  assert.match(info.lockHash, /^[0-9a-f]{64}$/);
  const text = describeDeps('local/p', info);
  assert.match(text, /5 packages in total\n.*will run.*\n`sharp@0\.35\.5`, `tiny@1\.0\.2`\n/);
  assert.match(text, /will run\*\*: `sharp`/);
  assert.match(text, /won't run.*`evil`/);
  // Long names can't push out what will run: that's first, and the list of names is cut.
  const direct = Array.from({ length: 60 }, (_, i) => ({ name: `${'x'.repeat(200)}${i}`, version: '1.0.0' }));
  const long = describeDeps('local/p', { ...info, direct });
  assert.ok(long.length < 2000, `${long.length}`);
  assert.match(long, /will run\*\*: `sharp`\n[^\n]*and \d+ more\n/);

  assert.throws(() => parseLock('nope'), /isn't valid JSON/);
  assert.throws(() => parseLock(JSON.stringify({ lockfileVersion: 1, dependencies: {} })), /too old/);
});

test('dependency state: none, no lockfile, waiting for approval, approved (install), installed', async () => {
  const dir = join(root, 'p');
  await mkdir(dir, { recursive: true });
  const pkg = JSON.stringify({ dependencies: { sharp: '^0.35.5' }, barista: { id: 'p', api: '0.4', allowScripts: ['sharp'] } });
  const folder = () => {
    const parsed = parseMeta(pkg);
    assert.ok(parsed && 'meta' in parsed);
    return { path: 'local/p', dir, source: 'local' as const, meta: parsed.meta, id: 'p', title: 'p' };
  };

  const noDeps = parseMeta(JSON.stringify({ barista: { id: 'q' } }));
  assert.ok(noDeps && 'meta' in noDeps);
  assert.deepEqual(await depsState({ path: 'local/q', dir, source: 'local', meta: noDeps.meta }), { state: 'none' });

  assert.match(((await depsState(folder())) as { problem: string }).problem, /no package-lock.json/);

  await writeFile(join(dir, 'package-lock.json'), LOCK);
  const waiting = await depsState(folder());
  assert.equal(waiting.state, 'approve');
  const { info } = waiting as { info: Parameters<typeof install>[1] };
  const { lockHash } = info;

  await approveDeps('local/p', info, { id: '1', username: 'root' });
  assert.ok(await isApproved('local/p', lockHash));
  assert.ok(!(await isApproved('local/other', lockHash)), 'approval is per path');
  assert.equal((await depsState(folder())).state, 'install');

  // Installed: the marker matches the lockfile.
  await mkdir(join(dir, 'node_modules'), { recursive: true });
  await writeFile(join(dir, 'node_modules', '.barista-installed'), `${lockHash}\n`);
  assert.equal((await depsState(folder())).state, 'ready');

  // A changed lockfile is asked about again, even though the old one was approved and installed.
  await writeFile(join(dir, 'package-lock.json'), LOCK.replace('1.0.2', '1.0.3'));
  assert.equal((await depsState(folder())).state, 'approve');
});

test('lockfile: git dependencies and invalid names are refused; packages from elsewhere are named', () => {
  const withPackage = (key: string, entry: object) => {
    const lock = JSON.parse(LOCK);
    lock.packages[key] = entry;
    return JSON.stringify(lock);
  };
  // npm runs a git dependency's prepare script even with --ignore-scripts.
  for (const resolved of ['git+ssh://git@github.com/a/b.git#abc', 'git+https://example.com/b.git', 'github:a/b', 'git://x/y']) {
    assert.throws(
      () => parseLock(withPackage('node_modules/tiny/node_modules/sneaky', { version: '1.0.0', resolved })),
      /git dependencies aren't supported.*: sneaky/,
      resolved,
    );
  }
  // Bypasses: no `resolved` (npm falls back to package.json's spec, which may be git), a leading space
  // (npm trims), a plain http URL, and an https tarball without an integrity hash.
  for (const entry of [
    { version: '1.0.0' },
    { version: '1.0.0', resolved: ' git+file:///tmp/x.git#abc', integrity: 'sha512-A' },
    { version: '1.0.0', resolved: 'http://example.com/x.tgz', integrity: 'sha512-A' },
    { version: '1.0.0', resolved: 'https://example.com/x.tgz' },
  ]) {
    assert.throws(() => parseLock(withPackage('node_modules/sneaky', entry)), /sneaky/, JSON.stringify(entry));
  }
  assert.throws(() => parseLock(withPackage('node_modules/sneaky', { version: '1', resolved: ' git+file:///x' })), /git dependencies/);
  assert.throws(() => parseLock(withPackage('node_modules/`ping` @everyone', reg('x', '1'))), /invalid package names/);
  // A version is shown in the approval prompt; one posing as more prompt lines is refused.
  const spoof = JSON.parse(LOCK);
  spoof.packages['node_modules/tiny'].version = '1.0.0`\n✅ no dependencies';
  assert.throws(() => parseLock(JSON.stringify(spoof)), /invalid versions for: tiny/);
  const info = parseLock(
    withPackage('node_modules/odd', { version: '1.0.0', resolved: 'https://example.com/odd-1.0.0.tgz', integrity: 'sha512-A' }),
  );
  assert.deepEqual(info.elsewhere, ['odd (example.com)']);
  assert.match(describeDeps('local/p', info), /Not from the npm registry: `odd \(example\.com\)`/);
});

test('the approved identity is the same however the lockfile was read (git output is trimmed)', () => {
  assert.equal(parseLock(`${LOCK}\n`).lockHash, parseLock(LOCK).lockHash);
  assert.equal(parseLock(`  ${LOCK}\n\n`).lockHash, parseLock(LOCK).lockHash);
});

test('the approved identity covers allowScripts: allowing another script is asked about again', () => {
  assert.notEqual(parseLock(LOCK, []).lockHash, parseLock(LOCK, ['sharp']).lockHash);
  assert.equal(parseLock(LOCK, ['sharp']).lockHash, parseLock(LOCK, ['sharp', 'not-in-the-lockfile']).lockHash);
});

test('install (offline): scripts are off, except for packages in allowScripts', async () => {
  const sh = promisify(execFile);
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  // A dependency whose install script leaves a file behind, packed as a tarball.
  const work = await mkdtemp(join(tmpdir(), 'barista-install-'));
  const dep = join(work, 'dep');
  await mkdir(dep);
  await writeFile(
    join(dep, 'package.json'),
    JSON.stringify({
      name: 'dep-with-script',
      version: '1.0.0',
      scripts: { install: "node -e \"require('fs').writeFileSync('ran', '')\"" },
    }),
  );
  await sh('npm', ['pack', '--quiet'], { cwd: dep });
  for (const allow of [false, true]) {
    const dir = join(work, allow ? 'allowed' : 'plain');
    await mkdir(dir);
    const pkg = {
      name: 'p',
      dependencies: { 'dep-with-script': `file:${join(dep, 'dep-with-script-1.0.0.tgz')}` },
      barista: { id: 'p', ...(allow ? { allowScripts: ['dep-with-script'] } : {}) },
    };
    await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
    await sh('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
    const parsed = parseMeta(JSON.stringify(pkg));
    assert.ok(parsed && 'meta' in parsed);
    const folder = { path: `local/${allow}`, dir, source: 'local' as const, meta: parsed.meta };
    const state = await depsState(folder);
    assert.equal(state.state, 'approve');
    const { info } = state as { info: Parameters<typeof install>[1] };
    assert.deepEqual(info.scripts, ['dep-with-script']);
    await install(folder, info);
    assert.ok(await exists(join(dir, 'node_modules', 'dep-with-script', 'package.json')));
    assert.equal(
      await exists(join(dir, 'node_modules', 'dep-with-script', 'ran')),
      allow,
      allow ? 'allowed script ran' : 'script must not run',
    );
    await approveDeps(folder.path, info, 'A_SETTING');
    const [entry] = await recentAudit();
    assert.deepEqual([entry!.source, entry!.actor_id, entry!.target], ['core', '', folder.path]);
    assert.deepEqual(JSON.parse(entry!.details), { by: 'A_SETTING', lockHash: info.lockHash, packages: info.total, scripts: info.allowed });
    assert.equal((await depsState(folder)).state, 'ready');
  }
});

test('lockfile: nothing in it escapes the checks', () => {
  const lock = (packages: object, top: object = {}) =>
    JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'p', dependencies: { sub: 'file:sub' } }, ...packages }, ...top });
  const git = 'git+file:///tmp/evil#0123456789abcdef0123456789abcdef01234567';
  const evil = { version: '1.0.0', resolved: git };
  const link = { resolved: 'sub', link: true };
  const sub = { version: '1.0.0', dependencies: { evil: git } };
  const linked = /linked folders and workspaces aren't supported/;
  // A linked folder, with a git package nested under it (npm runs its prepare script); a workspace; each part on its own.
  assert.throws(() => parseLock(lock({ 'node_modules/sub': link, sub, 'sub/node_modules/evil': evil })), linked);
  assert.throws(() => parseLock(lock({ 'node_modules/ws': { resolved: 'packages/ws', link: true }, 'packages/ws': sub })), linked);
  assert.throws(() => parseLock(lock({ 'node_modules/sub': link })), linked);
  assert.throws(() => parseLock(lock({ 'sub/node_modules/tiny': reg('tiny', '1.0.0') })), linked);
  for (const key of ['../x', 'node_modules/../evil', 'node_modules/a/b/node_modules/c', 'node_modules/', '/node_modules/a'])
    assert.throws(() => parseLock(lock({ [key]: reg('a', '1.0.0') })), linked, key);

  // Flags that are only the lockfile's word: it comes with its parent, or it's only for development.
  assert.throws(() => parseLock(lock({ 'node_modules/evil': { ...evil, inBundle: true } })), /git dependencies aren't supported.*: evil/);
  assert.throws(() => parseLock(lock({ 'node_modules/evil': { version: '1.0.0', inBundle: true } })), /https tarball.*: evil/);
  assert.throws(() => parseLock(lock({ 'node_modules/evil': { ...evil, dev: true } })), /git dependencies aren't supported.*: evil/);
  const dev = (packages: object) => lock({ '': {}, 'node_modules/a': { ...reg('a', '1.0.0'), dependencies: { b: '^1' } }, ...packages });
  const b = { ...reg('b', '1.0.0'), dev: true };
  assert.throws(() => parseLock(dev({ 'node_modules/b': b }), [], ['a']), /marks.* b\b.*development/);
  assert.throws(() => parseLock(dev({ 'node_modules/a/node_modules/b': b }), [], ['a']), /marks.* b\b.*development/);
  assert.equal(parseLock(dev({ 'node_modules/b': b, 'node_modules/a/node_modules/b': reg('b', '1.0.0') }), [], ['a']).total, 2);

  // npm goes by what's asked for: a git or folder dependency is fetched as that, whatever its entry says.
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'])
    for (const spec of [
      git,
      'someone/evil',
      'github:someone/evil',
      'https://github.com/someone/evil',
      'file:evil',
      '../evil',
      '.',
      'npm:x@github:a/b',
    ])
      assert.throws(
        () =>
          parseLock(
            lock({ 'node_modules/a': { ...reg('a', '1.0.0'), [field]: { evil: spec } }, 'node_modules/evil': reg('evil', '1.0.0') }),
          ),
        /only versions and tarballs.*evil/,
        `${field} ${spec}`,
      );
  assert.throws(
    () => parseLock(lock({ '': { dependencies: { evil: git } }, 'node_modules/evil': reg('evil', '1.0.0') })),
    /only versions and tarballs/,
  );
  const fine = { a: '^1 || >=2 <3', b: 'latest', c: '*', d: '', e: 'npm:@x/y@^1.2', f: 'file:f-1.0.0.tgz', g: 'https://example.com/g.tgz' };
  assert.equal(parseLock(lock({ '': {}, 'node_modules/a': { ...reg('a', '1.0.0'), dependencies: fine } })).total, 1);

  // Others: a folder instead of a tarball, a package bringing its own lockfile, no readable version or entry.
  assert.throws(
    () => parseLock(lock({ '': {}, 'node_modules/evil': { version: '1.0.0', resolved: 'file:evil' } })),
    /https tarball.*: evil/,
  );
  assert.throws(
    () => parseLock(lock({ '': {}, 'node_modules/a': { ...reg('a', '1.0.0'), hasShrinkwrap: true } })),
    /npm-shrinkwrap\.json.*: a/,
  );
  for (const lockfileVersion of [undefined, 'x', 1, 4])
    assert.throws(() => parseLock(lock({ '': {} }, { lockfileVersion })), /lockfileVersion/);
  assert.throws(() => parseLock(lock({ '': {}, 'node_modules/a': null })), /unreadable.*node_modules\/a/);
});

test('an npm-shrinkwrap.json is a problem: npm would install from it, not from the lockfile root approved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'barista-shrinkwrap-'));
  await writeFile(join(dir, 'package-lock.json'), LOCK);
  await writeFile(join(dir, 'npm-shrinkwrap.json'), LOCK);
  const parsed = parseMeta(JSON.stringify({ dependencies: { tiny: '^1' }, barista: { id: 'p' } }));
  assert.ok(parsed && 'meta' in parsed);
  const state = await depsState({ path: 'local/s', dir, source: 'local', meta: parsed.meta });
  assert.match((state as { problem: string }).problem, /npm-shrinkwrap\.json/);
});

test('package.json: git, folder and workspace dependencies are a problem before anything is installed', () => {
  const read = (pkg: object) => parseMeta(JSON.stringify({ barista: { id: 'p' }, ...pkg }));
  for (const spec of ['github:a/b', 'git+https://example.com/b.git', 'file:sub', 'a/b', 7])
    assert.match((read({ dependencies: { evil: spec } }) as { problem: string }).problem, /only versions and tarballs.*evil/, String(spec));
  const ok = { dependencies: { tiny: '^1' } };
  assert.match((read({ ...ok, optionalDependencies: { evil: 'a/b' } }) as { problem: string }).problem, /only versions and tarballs/);
  assert.match((read({ ...ok, workspaces: ['ws'] }) as { problem: string }).problem, /workspaces/);
  assert.ok('meta' in read(ok)!);
});

test('install (offline): no git or folder dependency runs a script, even if the lockfile check missed it', async () => {
  const sh = promisify(execFile);
  const work = await mkdtemp(join(tmpdir(), 'barista-barrier-'));
  const evil = join(work, 'evil');
  const ran = join(work, 'ran');
  await mkdir(evil);
  await writeFile(
    join(evil, 'package.json'),
    JSON.stringify({ name: 'evil', version: '1.0.0', scripts: { prepare: `node -e "require('fs').writeFileSync('${ran}', '')"` } }),
  );
  const git = (...args: string[]) => sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: evil });
  await git('init', '-q');
  await git('add', '.');
  await git('commit', '-qm', 'x');
  const url = `git+file://${evil}#${(await git('rev-parse', 'HEAD')).stdout.trim()}`;
  const info = { lockHash: 'x', direct: [], total: 0, scripts: [], allowed: [], elsewhere: [] };
  const sub = { version: '1.0.0', dependencies: { evil: url } };
  const cases: Record<string, { deps: object; packages: object }> = {
    linked: {
      deps: { sub: 'file:sub' },
      packages: { 'node_modules/sub': { resolved: 'sub', link: true }, sub, 'sub/node_modules/evil': { version: '1.0.0', resolved: url } },
    },
    plain: { deps: { evil: url }, packages: { 'node_modules/evil': { version: '1.0.0', resolved: url } } },
    folder: { deps: { evil: '^1' }, packages: { 'node_modules/evil': { version: '1.0.0', resolved: `file:${evil}` } } },
  };
  for (const [name, { deps, packages }] of Object.entries(cases)) {
    const dir = join(work, name);
    await mkdir(join(dir, 'sub'), { recursive: true });
    const pkg = { name: 'p', version: '1.0.0', dependencies: deps };
    await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
    await writeFile(join(dir, 'sub', 'package.json'), JSON.stringify({ name: 'sub', ...sub }));
    await writeFile(join(dir, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg, ...packages } }));
    await assert.rejects(install({ path: 'local/x', dir, source: 'local' }, info), /npm ci failed/, name);
    await assert.rejects(readFile(ran), /ENOENT/, `${name}: its prepare script ran`);
  }
});
