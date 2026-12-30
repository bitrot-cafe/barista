import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

/* Logins for private plugin repos: finding the line, and what the real git does with it, against a local server. */

const root = await mkdtemp(join(tmpdir(), 'barista-git-'));
process.env.BARISTA_PLUGINS_DIR = join(root, 'plugins');
process.env.BARISTA_CONFIG_DIR = join(root, 'config');
// A helper of the machine's, which must never be asked.
process.env.HOME = root;
await mkdir(join(root, 'config'));
await mkdir(join(root, 'plugins', 'repos'), { recursive: true });
await writeFile(join(root, '.gitconfig'), '[credential]\n\thelper = "!f() { echo username=machine; echo password=machine; }; f"\n');

const { runCommand } = await import('../src/exec.js');
const { explain, gitEnv, loginFor, parseLogins, pickLogin } = await import('../src/git-credentials.js');

const sh = promisify(execFile);
const LOGIN = { user: 'bot', password: `p%"$x'\`y` };
const basic = `Basic ${Buffer.from(`${LOGIN.user}:${LOGIN.password}`).toString('base64')}`;

/** What each server was asked for, with the login it got. */
const seen: { at: string; url: string; auth?: string }[] = [];
const servers: Server[] = [];
/** Serves the repo's files to who logs in; `/moved/` is redirected to `to`. */
async function serve(at: string, to?: string) {
  const server = createServer(async (req, res) => {
    const url = req.url!.split('?')[0]!;
    seen.push({ at, url, auth: req.headers.authorization });
    if (to && url.startsWith('/moved/'))
      return void res.writeHead(302, { location: `${to}${req.url!.replace('/moved/', '/team/')}` }).end();
    if (req.headers.authorization !== basic) return void res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
    const file = url.replace(/^\/team\/repo(\.git)?\//, '');
    const body = await readFile(join(root, 'bare.git', file)).catch(() => null);
    res.writeHead(body ? 200 : 404).end(body ?? undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let other: string;
let home: string;
before(async () => {
  const work = join(root, 'work');
  await mkdir(work);
  const git = (...args: string[]) =>
    sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd: work });
  await writeFile(join(work, 'hello'), 'hi');
  await git('init', '--quiet');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'first');
  await git('clone', '--quiet', '--bare', work, join(root, 'bare.git'));
  await sh('git', ['update-server-info'], { cwd: join(root, 'bare.git') });
  other = await serve('other');
  home = await serve('home', other);
});
after(() => {
  for (const s of servers) s.close();
});

let n = 0;
/** Clone `url`, with the login meant for `scope`. */
async function clone(url: string, login: typeof LOGIN | null = LOGIN, scope = url) {
  seen.length = 0;
  const dir = join(root, `clone${++n}`);
  await runCommand('git', ['clone', '--quiet', '--', url, dir], root, { env: gitEnv(scope, login), hide: login?.password });
  return dir;
}

test('git logs in to the repo, however its URL is written, and keeps nothing', async () => {
  for (const path of ['/team/repo', '/team/repo.git', '/team/repo/']) {
    const dir = await clone(`${home}${path}`);
    assert.equal(await readFile(join(dir, 'hello'), 'utf8'), 'hi', path);
    assert.equal(seen[0]!.auth, undefined, 'only once it is asked for');
    const config = await readFile(join(dir, '.git', 'config'), 'utf8');
    assert.ok(!config.includes('bot') && !config.includes('helper'), config);
    await runCommand('git', ['fetch', '--quiet', 'origin'], dir, { env: gitEnv(`${home}${path}`, LOGIN) });
  }
});

test('nobody else gets it: a redirect to another server, another repo, host, port or protocol', async () => {
  await assert.rejects(clone(`${home}/moved/repo`), /could not read Username/);
  const there = seen.filter((s) => s.at === 'other');
  assert.ok(there.length > 0, 'it was redirected');
  assert.ok(there.every((s) => s.auth === undefined));
  assert.ok(!seen.some((s) => s.auth), 'nor did the machine’s helper answer');

  const fill = async (protocol: string, host: string, path: string) => {
    const env = { PATH: process.env.PATH, HOME: root, GIT_TERMINAL_PROMPT: '0', ...gitEnv('https://git.example.org/team/a.git', LOGIN) };
    const run = sh('sh', ['-c', `printf 'protocol=${protocol}\\nhost=${host}\\npath=${path}\\n\\n' | git credential fill`], {
      cwd: root,
      env,
    });
    return run.then(
      (r) => r.stdout,
      () => 'nothing',
    );
  };
  assert.ok((await fill('https', 'git.example.org', 'team/a.git')).includes(`password=${LOGIN.password}\n`));
  for (const [protocol, host, path] of [
    ['http', 'git.example.org', 'team/a.git'],
    ['https', 'git.example.org', 'team/b.git'],
    ['https', 'git.example.org:8443', 'team/a.git'],
    ['https', 'evil.example.org', 'team/a.git'],
    ['https', 'x.git.example.org', 'team/a.git'],
  ] as const)
    assert.equal(await fill(protocol, host, path), 'nothing', `${protocol} ${host} ${path}`);
});

test('refused, or none: said in terms of the file; a password is never in an error', async () => {
  const wrong = { user: 'bot', password: 'wr/ong' };
  const url = `${home}/team/repo`;
  const refused = await clone(url, wrong).then(
    () => '',
    (e: Error) => explain(e.message, url, { line: 3 }),
  );
  assert.match(refused, /^127\.0\.0\.1:\d+ refused the login in `config\/git-credentials` \(line 3\)/);
  const none = await clone(url, null).then(
    () => '',
    (e: Error) => explain(e.message, url, null),
  );
  assert.match(none, /wants a login for this repo.*Add one to `config\/git-credentials`$/);
  assert.match(explain("fatal: repository 'x' not found", 'https://h/a', { line: 2 }), /isn't allowed to read it/);
  const branch = 'fatal: Remote branch x not found in upstream origin';
  assert.equal(explain(branch, 'https://h/a', { line: 2 }), branch, 'a wrong branch is no login problem');
  assert.equal(explain('fatal: something else', 'https://h/a', { line: 2 }), 'fatal: something else');

  const echo = runCommand('sh', ['-c', 'echo "you sent wr/ong, or wr%2Fong" >&2; exit 1'], root, { hide: wrong.password });
  await assert.rejects(echo, (e: Error) => /you sent •••, or •••/.test(e.message) && !/ong/.test(e.message));
});

test('a command without a login (npm, local git) has none in its environment', async () => {
  process.env.BARISTA_GIT_PASSWORD = 'from outside';
  const env = await runCommand('env', ['-0'], root);
  delete process.env.BARISTA_GIT_PASSWORD;
  assert.doesNotMatch(env, /BARISTA_|GIT_CONFIG|credential/);
});

test('the file: which lines count, and which login a repo gets', () => {
  const { logins, bad } = parseLogins(
    [
      '# comment',
      '',
      'https://host-user:tok@git.example.org',
      'https://repo-user:p%40ss%2Fword@Git.Example.org/Team/Plugins.git',
      'https://git.example.org/no/login',
      'http://u:p@git.example.org',
      'https://u:half%zz@git.example.org',
      'https://u:line%0abreak@git.example.org',
      'not a line',
      '  https://port:tok@git.example.org:8443/  ',
      'https://second:tok@git.example.org',
      'https://u:tok@std.example.org:443',
    ].join('\r\n'),
  );
  assert.deepEqual(bad, [5, 6, 7, 8, 9]);
  const who = (url: string) => pickLogin(logins, url)?.user;
  for (const url of [
    'https://git.example.org/team/plugins',
    'https://GIT.example.org/Team/plugins.git',
    'https://git.example.org/team/plugins/',
  ])
    assert.equal(who(url), 'repo-user', url);
  assert.equal(pickLogin(logins, 'https://git.example.org/team/plugins')!.password, 'p@ss/word');
  assert.equal(who('https://git.example.org/team/plugins2'), 'host-user', 'the first of the host’s lines');
  assert.equal(who('https://git.example.org:8443/team/plugins'), 'port');
  assert.equal(who('https://std.example.org/a/b'), 'u', ':443 is https without a port');
  for (const url of ['https://example.org/a/b', 'https://evil-git.example.org/a/b', 'http://git.example.org/a/b', '/some/path'])
    assert.equal(who(url), undefined, url);
});

test('read each time; a missing or unreadable file is no logins, and warnings never quote it', async (t) => {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const)
    t.mock.method(console, level, (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  const file = join(root, 'config', 'git-credentials');
  const url = 'https://git.example.org/a/b';
  assert.equal(await loginFor(url), null);
  await writeFile(file, 'https://u:one@git.example.org\nhttps://oops-tok3n@git.example.org\n', { mode: 0o600 });
  assert.equal((await loginFor(url))?.password, 'one');
  await writeFile(file, 'https://u:two@git.example.org\n'); // (keeps its mode)
  assert.equal((await loginFor(url))?.password, 'two');
  assert.ok(!lines.some((l) => l.includes('chmod')));
  await chmod(file, 0o644);
  await loginFor(url);
  await loginFor(url);
  assert.equal(lines.filter((l) => l.includes('chmod 600')).length, 1, 'told once');
  assert.ok(lines.some((l) => /line 2 isn't/.test(l)));
  assert.ok(!lines.some((l) => l.includes('tok3n')));
});

test('a file its group can read is warned about too', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  const file = join(root, 'config', 'git-credentials');
  await writeFile(file, 'https://u:three@git.example.org\n');
  await chmod(file, 0o640);
  await loginFor('https://git.example.org/a/b');
  assert.equal(lines.filter((l) => l.includes('chmod 600')).length, 1);
});
