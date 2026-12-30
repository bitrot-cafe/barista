import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';

// See repos.test.ts: BARISTA_PLUGINS_DIR first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'barista-requires-'));
process.env.BARISTA_PLUGINS_DIR = root;
process.env.BARISTA_CONFIG_DIR = `${root}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const repos = await import('../src/repos.js');
const { loadLate, loadPlugins, startPlugins, stopPlugins, timeouts, unloadPlugin } = await import('../src/loader.js');
const { disabledPlugins, plugins } = await import('../src/registry.js');
const { currentPlugin } = await import('../src/guard.js');
const { brokenByUpdate, stopLayers } = await import('../src/requires.js');
const { parseMeta } = await import('../src/plugin-meta.js');
await import('../src/commands.js'); // sets the !root / !admin groups
const { rootGroup } = await import('../src/root.js');
const { pluginsGroup } = await import('../src/operate.js');
const { setRoles } = await import('../src/roles.js');

const ROOT = '100000000000000001';
const ADMIN = '100000000000000002';
setRoles(`roles:\n  root:\n    users: ["${ROOT}"]\n  admin:\n    users: ["${ADMIN}"]\n`);

const db = openDb('sqlite::memory:');
const g = globalThis as any;
g.currentPlugin = currentPlugin;
const saved = { ...timeouts };
before(async () => {
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});
beforeEach(async () => {
  Object.assign(timeouts, saved);
  for (const p of [...plugins]) await unloadPlugin(p.path, { force: true });
  disabledPlugins.length = 0;
  for (const t of ['plugins_enabled', 'plugins_protected', 'plugin_ids'] as const) await db.deleteFrom(t).execute();
  g.log = [];
});

const client = new EventEmitter() as unknown as Client;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => unknown) => {
  for (let i = 0; i < 400 && !ok(); i++) await tick();
  assert.ok(ok(), 'timed out');
};

type Opts = { id?: string; version?: string; requires?: Record<string, string>; body?: string; factory?: string; command?: string };
/** A plugin on disk (each test uses names of its own: a module is imported once per process). It logs its life in globalThis.log. */
async function write(name: string, { id = name, version = '1.0.0', requires, body = '', factory = '', command = name }: Opts = {}) {
  const dir = join(root, 'local', name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ version, barista: { api: '0.9', fluxer: '3', id, ...(requires ? { requires } : {}) } }),
  );
  await writeFile(
    join(dir, 'index.ts'),
    `const g = globalThis as any;
export default async (bot) => {
  g.log.push('${name} factory'); (g.bots ??= {})['${name}'] = bot;
  ${factory}
  return {
    commands: [{ name: '${command}', description: 'x', run: async () => {} }],
    setup: async () => void g.log.push('${name} setup'),
    stop: async () => void g.log.push('${name} stop'),
    ${body}
  };
};\n`,
  );
  return `local/${name}`;
}
const folder = async (path: string) => (await repos.findPluginFolders()).find((f) => f.path === path)!;
const enable = async (...paths: string[]) => {
  for (const p of paths) await repos.enablePlugin(await folder(p), 'test');
};
const load = async (path: string) => loadLate(await folder(path), client);
/** Enable and try to load each, in this order (one before its provider waits, then comes up with it). */
const up = async (...paths: string[]) => {
  for (const p of paths) {
    await enable(p);
    await load(p);
  }
};
const running = () => plugins.map((p) => p.path.replace('local/', '')).sort();
const reason = (path: string) => disabledPlugins.find((d) => d.path === path)?.reason;

/** Run a command as `user`, ✅ to every prompt. Returns what it said. */
async function run(command: 'root' | 'admin', names: string[], options: Record<string, unknown>, user = ROOT) {
  let c: any = command === 'root' ? rootGroup : pluginsGroup;
  for (const n of command === 'root' ? ['plugins', ...names] : names) c = c.subcommands.find((s: any) => s.name === n);
  const said: string[] = [];
  const say = (content: any) => void said.push(typeof content === 'string' ? content : JSON.stringify(content));
  await c.run({
    user: { id: user, username: 'someone' },
    client,
    prefix: '!',
    options,
    args: options.args ?? [],
    typing: async () => {},
    usage: async () => say('usage'),
    reply: async (content: unknown) => {
      say(content);
      return {
        id: 'prompt',
        react: async (emoji: string) => {
          if (emoji === '❌')
            setImmediate(() =>
              (client as any).emit(Events.MessageReactionAdd, { messageId: 'prompt', userId: user, emoji: { name: '✅' } }),
            );
        },
        edit: async (m: { content: string; embeds?: unknown[] }) => void say(m.embeds?.length ? m : m.content),
        removeAllReactions: async () => {},
      };
    },
  });
  return said;
}

test('package.json: requires maps ids to ranges; anything else is a problem', () => {
  const meta = (requires: unknown) => parseMeta(JSON.stringify({ barista: { api: '0.9', fluxer: '3', id: 'me', requires } })) as any;
  assert.deepEqual(meta({ economy: '^1.2' }).meta.requires, { economy: '^1.2' });
  assert.equal(meta({}).meta.requires, undefined);
  for (const bad of [
    ['economy'],
    { economy: 'latest' },
    { economy: '' },
    { economy: 1 },
    { Economy: '1' },
    { economy: '1`x' },
    { me: '1' },
  ])
    assert.match(meta(bad).problem, /barista\.requires/, JSON.stringify(bad));
});

test('startup: providers first, whatever the folder order; calls run as the provider, always async, args and results through', async () => {
  await write('aa-user', {
    requires: { 'zz-bank': '^1.2' },
    body: `setup: async () => g.log.push('aa setup ' + (await bot.plugin('zz-bank').pay('u', 50))),`,
  });
  await write('zz-bank', {
    version: '1.3.0',
    body: `exports: { pay: (user, n) => user + n + ':' + g.currentPlugin(), boom: () => { throw new Error('no funds'); }, fn: () => () => {}, data: () => ({ a: 1 }) },`,
  });
  await enable('local/aa-user', 'local/zz-bank');
  await loadPlugins();
  await startPlugins(client);
  assert.deepEqual(g.log, ['zz-bank factory', 'aa-user factory', 'zz-bank setup', 'aa setup u50:local/zz-bank']);
  const bank = g.bots['aa-user'].plugin('zz-bank');
  const failing = bank.boom();
  assert.ok(failing instanceof Promise, 'a sync throw is a rejection');
  await assert.rejects(failing, /no funds/);
  assert.deepEqual(await bank.data(), { a: 1 });
  await assert.rejects(bank.fn(), /returned a function/);
  await assert.rejects(
    bank.pay(() => {}),
    /can't be passed/,
  );
  assert.throws(() => g.bots['aa-user'].plugin('other'), /isn't in this plugin's package.json/);
});

test('exports that aren’t functions fail the provider’s load, naming the key', async () => {
  const path = await write('badexp', { body: 'exports: { rate: 5 },' });
  await enable(path);
  assert.match((await load(path))!.reason, /"rate" isn't one/);
});

test('waiting: not enabled, stopped, wrong version, failed to load; the reason follows, and it loads once the provider does', async () => {
  const user = await write('w-user', { requires: { 'w-bank': '^2' } });
  const bank = await write('w-bank', { version: '2.1.0', factory: `if (g.bankFails) throw new Error('nope');` });
  const old = await write('w-old', { id: 'w-bank', version: '1.0.0' });
  await enable(user);
  const failed = await load(user);
  assert.equal(failed?.blocked, 'requires');
  assert.match(reason(user)!, /waiting for `w-bank` `\^2` \(not enabled\)/);
  assert.deepEqual(g.log, [], 'its code never ran');

  await enable(old);
  await load(old);
  assert.match(reason(user)!, /v1\.0\.0 is running/);
  await unloadPlugin(old);
  await repos.disablePlugin(old);
  disabledPlugins.splice(0, disabledPlugins.length, ...disabledPlugins.filter((d) => d.path !== old));

  g.bankFails = true;
  await enable(bank);
  await load(bank);
  assert.match(reason(user)!, /it isn't loaded either/);
  g.bankFails = false;
  assert.equal(await load(bank), null);
  assert.deepEqual(running(), ['w-bank', 'w-user'], 'came back by itself');

  await repos.setStopped(bank, 'admin');
  await unloadPlugin(bank, { stoppedReason: 'stopped by an admin' });
  assert.deepEqual(running(), []);
  assert.match(reason(user)!, /stopped by an admin/);
  assert.equal((await repos.stoppedPlugins()).has(user), false, 'waiting, not stopped');
});

test('a circle loads nothing and says so; the others load', async () => {
  await write('c-a', { requires: { 'c-b': '1' } });
  await write('c-b', { requires: { 'c-a': '1' } });
  await write('c-ok');
  await enable('local/c-a', 'local/c-b', 'local/c-ok');
  await loadPlugins();
  assert.deepEqual(running(), ['c-ok']);
  assert.match(reason('local/c-a')!, /`c-a` → `c-b` → `c-a`/);
});

test('a command clash at startup takes out the loser’s dependents too', async () => {
  await write('k-bank', { command: 'same' });
  await write('k-rival', { command: 'same' });
  await write('k-user', { requires: { 'k-bank': '1' } });
  await enable('local/k-bank', 'local/k-rival', 'local/k-user');
  await loadPlugins();
  assert.deepEqual(running(), []);
  assert.match(reason('local/k-user')!, /waiting for `k-bank`.*it isn't loaded either/);
  assert.equal(g.bots['k-user'].signal.aborted, true);
});

test('stop: dependents first, deepest first, a diamond once; the provider still serves their stop hooks; they come back with it', async () => {
  await write('s-bank', { body: `exports: { flush: async (who) => void g.log.push('flush ' + who) },` });
  const flush = (n: string) => `stop: async () => { await bot.plugin('s-bank').flush('${n}'); g.log.push('${n} stop'); },`;
  await write('s-shop', { requires: { 's-bank': '1' }, body: flush('s-shop') });
  await write('s-mall', { requires: { 's-shop': '1', 's-bank': '1' }, body: flush('s-mall') });
  await enable('local/s-bank', 'local/s-shop', 'local/s-mall');
  await loadPlugins();
  await startPlugins(client);
  assert.deepEqual(
    stopLayers().map((l) => l.map((p) => p.path)),
    [['local/s-mall'], ['local/s-shop'], ['local/s-bank']],
  );
  g.log = [];
  assert.deepEqual(await unloadPlugin('local/s-bank'), { loaded: true });
  assert.deepEqual(g.log, ['flush s-mall', 's-mall stop', 'flush s-shop', 's-shop stop', 's-bank stop']);
  assert.equal(await load('local/s-bank'), null);
  assert.deepEqual(running(), ['s-bank', 's-mall', 's-shop']);
});

test('stop: waits for a call under way; dependents share the grace; one that hangs is reported', async () => {
  await write('h-bank', { body: `exports: { slow: () => new Promise((r) => (g.finishSlow = () => r('paid'))) },` });
  for (const n of ['h-one', 'h-two']) await write(n, { requires: { 'h-bank': '1' }, body: 'stop: () => new Promise(() => {}),' });
  await enable('local/h-bank');
  await load('local/h-bank');
  const provider = plugins[0]!.load;
  await enable('local/h-one', 'local/h-two');
  await load('local/h-one');
  await load('local/h-two');
  const call = g.bots['h-one'].plugin('h-bank').slow();
  await tick();
  assert.equal(provider.runs, 1, 'counted as the provider’s work');
  timeouts.grace = 200;
  const started = Date.now();
  const stopping = unloadPlugin('local/h-bank');
  await until(() => plugins.length === 1);
  assert.ok(Date.now() - started < 380, 'both at once');
  g.finishSlow();
  assert.equal(await call, 'paid');
  const result = await stopping;
  assert.equal(result.problem, undefined);
  assert.deepEqual(result.unclean?.map((u) => u.path).sort(), ['local/h-one', 'local/h-two']);
});

test('--force reaches the dependents', async () => {
  await write('f-bank');
  await write('f-user', { requires: { 'f-bank': '1' }, body: 'stop: () => new Promise(() => {}),' });
  await up('local/f-user', 'local/f-bank');
  timeouts.stop = 50;
  const started = Date.now();
  const { unclean } = await unloadPlugin('local/f-bank', { force: true });
  assert.ok(Date.now() - started < 1000);
  assert.equal(unclean?.length, 1);
});

test('a provider stopped while its dependent is loading: the dependent doesn’t come up without it', async () => {
  await write('r-bank');
  await write('r-user', { requires: { 'r-bank': '1' }, factory: 'await new Promise((r) => (g.finishLoad = r));' });
  await enable('local/r-bank');
  await load('local/r-bank');
  await enable('local/r-user');
  const loading = load('local/r-user');
  await until(() => g.finishLoad);
  await unloadPlugin('local/r-bank');
  g.finishLoad();
  assert.equal((await loading)?.blocked, 'requires');
  assert.deepEqual(running(), []);
  assert.ok(!g.log.includes('r-user setup'));
});

test('a provider stopped while its dependent is in setup: the stop waits for it, then takes it down; no deadlock', async () => {
  await write('d-bank');
  await write('d-user', { requires: { 'd-bank': '1' }, body: 'setup: () => new Promise((r) => (g.finishSetup = r)),' });
  await enable('local/d-bank');
  await load('local/d-bank');
  await enable('local/d-user');
  const loading = load('local/d-user');
  await until(() => g.finishSetup);
  const stopping = unloadPlugin('local/d-bank');
  await tick(30);
  assert.deepEqual(running(), ['d-bank', 'd-user']);
  g.finishSetup();
  await loading;
  await stopping;
  assert.deepEqual(running(), []);
});

test('the provider is matched by its declared id and kept: renaming it is harmless, a second one doesn’t take over', async () => {
  await write('p-fork-a', { id: 'p-bank', command: 'pa', body: `exports: { who: () => 'a' },` });
  await write('p-fork-b', { id: 'p-bank', command: 'pb', body: `exports: { who: () => 'b' },` });
  await write('p-user', { requires: { 'p-bank': '1' } });
  await repos.setPluginId('local/p-fork-a', 'vault', 'test');
  await up('local/p-user', 'local/p-fork-a');
  const api = g.bots['p-user'].plugin('p-bank');
  assert.equal(await api.who(), 'a');
  await enable('local/p-fork-b');
  await load('local/p-fork-b');
  assert.equal(await g.bots['p-user'].plugin('p-bank').who(), 'a', 'still the one it loaded with');
  // Loaded again, it means the one running under the id.
  await unloadPlugin('local/p-user');
  await load('local/p-user');
  assert.equal(await g.bots['p-user'].plugin('p-bank').who(), 'b');
  // Neither runs under it: ambiguous.
  await unloadPlugin('local/p-user');
  await unloadPlugin('local/p-fork-b');
  await repos.setPluginId('local/p-fork-b', 'safe', 'test');
  await load('local/p-fork-b');
  assert.match((await load('local/p-user'))!.reason, /both declare it/);
});

test('two running plugins declare the id: a dependent waits, and comes up by itself once one is stopped or disabled', async () => {
  await write('twin-fork-a', { id: 'twin-bank', command: 'twa', body: `exports: { who: () => 'a' },` });
  await write('twin-fork-b', { id: 'twin-bank', command: 'twb', body: `exports: { who: () => 'b' },` });
  await write('twin-user', { requires: { 'twin-bank': '1' } });
  await repos.setPluginId('local/twin-fork-a', 'twin-one', 'test');
  await repos.setPluginId('local/twin-fork-b', 'twin-two', 'test');
  await enable('local/twin-fork-a', 'local/twin-fork-b', 'local/twin-user');
  await loadPlugins();
  await startPlugins(client);
  assert.match(reason('local/twin-user')!, /both declare it/);
  await run('admin', ['stop'], { plugin: 'local/twin-fork-a' });
  assert.deepEqual(running(), ['twin-fork-b', 'twin-user']);
  assert.equal(await g.bots['twin-user'].plugin('twin-bank').who(), 'b');
  // Again with disable. (The first is back, then the user is loaded anew.)
  await run('admin', ['start'], { plugin: 'local/twin-fork-a' });
  await unloadPlugin('local/twin-user');
  assert.match((await load('local/twin-user'))!.reason, /both declare it/);
  await run('root', ['disable'], { plugin: 'local/twin-fork-b' });
  assert.deepEqual(running(), ['twin-fork-a', 'twin-user']);
  assert.equal(await g.bots['twin-user'].plugin('twin-bank').who(), 'a');
});

test('a stop that throws: the provider can still be used and stopped, and the other dependents finish first', async () => {
  await write('t-bank', { body: `exports: { x: () => 1 },` });
  await write('t-bad', { requires: { 't-bank': '1' } });
  await write('t-slow', { requires: { 't-bank': '1' }, body: 'stop: () => new Promise((r) => setTimeout(r, 30)),' });
  await up('local/t-bank', 'local/t-bad', 'local/t-slow');
  const bad = plugins.find((p) => p.path === 'local/t-bad')!;
  const { stop } = bad;
  Object.defineProperty(bad, 'stop', {
    configurable: true,
    get: () => {
      throw new Error('boom');
    },
  });
  await assert.rejects(unloadPlugin('local/t-bank'), /boom/);
  assert.deepEqual(running(), ['t-bad', 't-bank']);
  assert.equal(await load('local/t-slow'), null, 'it can be used again');
  Object.defineProperty(bad, 'stop', { value: stop });
  assert.deepEqual(await unloadPlugin('local/t-bank'), { loaded: true });
  assert.deepEqual(running(), []);
});

test('bytes go across between plugins; an object holding a function doesn’t', async () => {
  await write('y-bank', { body: `exports: { bytes: () => Buffer.alloc(1000, 7), bad: () => ({ fn: () => 1 }) },` });
  await write('y-user', { requires: { 'y-bank': '1' } });
  await up('local/y-bank', 'local/y-user');
  const api = g.bots['y-user'].plugin('y-bank');
  assert.equal((await api.bytes()).length, 1000);
  await assert.rejects(api.bad(), /returned a function/);
});

test('leftover code: calls are refused once either side is over', async () => {
  await write('l-bank', { body: `exports: { x: () => 1 },` });
  await write('l-user', { requires: { 'l-bank': '1' } });
  await up('local/l-user', 'local/l-bank');
  const { plugin } = g.bots['l-user'];
  const api = plugin('l-bank');
  await unloadPlugin('local/l-user');
  await assert.rejects(api.x(), /plugin local\/l-user was stopped/);
  assert.throws(() => plugin('l-bank'), /was stopped/);
});

test('enable offers the providers in the same prompt, and loads them first', async () => {
  await write('e-base');
  await write('e-bank', { requires: { 'e-base': '1' } });
  await write('e-user', { requires: { 'e-bank': '1' } });
  const said = await run('root', ['enable'], { plugin: 'e-user' });
  assert.match(said[0]!, /It needs \*\*`local\/e-base`\*\*, \*\*`local\/e-bank`\*\*: ✅ enables that too/);
  assert.match(said.at(-1)!, /Enabled and loaded `local\/e-user`.*`local\/e-base` is enabled too/);
  assert.deepEqual(running(), ['e-bank', 'e-base', 'e-user']);
  const info = await run('root', ['info'], { args: ['e-bank'] });
  assert.match(info[0]!, /"Needs".*e-base.*"Needed by".*e-user/);
});

test('enable offers to start a provider an admin stopped, also one behind a waiting provider', async () => {
  await write('v-base');
  await write('v-bank', { requires: { 'v-base': '1' } });
  await write('v-user', { requires: { 'v-bank': '1' } });
  await up('local/v-base', 'local/v-bank');
  await run('admin', ['stop'], { plugin: 'v-base' });
  assert.deepEqual(running(), []);
  const said = await run('root', ['enable'], { plugin: 'v-user' });
  assert.match(said[0]!, /It needs \*\*`local\/v-base`\*\*, now stopped: ✅ starts that too/);
  assert.doesNotMatch(said[0]!, /It will wait/);
  assert.match(said.at(-1)!, /Enabled and loaded `local\/v-user`.*`local\/v-base` is started too/);
  assert.deepEqual(running(), ['v-bank', 'v-base', 'v-user']);
  assert.equal((await repos.stoppedPlugins()).size, 0);
});

test('enable with a provider nobody has, or a clashing one: waits, or nothing is enabled', async () => {
  await write('n-user', { requires: { 'n-bank': '1' } });
  const said = await run('root', ['enable'], { plugin: 'n-user' });
  assert.match(said[0]!, /It will wait, not load: .*no plugin here provides it/);
  assert.match(said.at(-1)!, /didn't load: waiting for `n-bank`/);

  await write('x-taken', { command: 'taken' });
  await write('x-bank', { command: 'taken' });
  await write('x-user', { requires: { 'x-bank': '1' } });
  await enable('local/x-taken');
  await load('local/x-taken');
  const refused = await run('root', ['enable'], { plugin: 'x-user' });
  assert.match(refused.at(-1)!, /Not enabled: `local\/x-user`/);
  const on = await repos.enabledPaths();
  assert.ok(!on.has('local/x-bank') && !on.has('local/x-user'));
});

test('stop names what goes with it; an admin can’t stop what a protected plugin needs, root can; start says what came back', async () => {
  await write('o-bank');
  await write('o-user', { requires: { 'o-bank': '1' } });
  await up('local/o-user', 'local/o-bank');
  await repos.setProtected('o-user', 'root');
  assert.match((await run('admin', ['stop'], { plugin: 'o-bank' }, ADMIN))[0]!, /Can't stop it: `o-user` is protected/);
  assert.deepEqual(running(), ['o-bank', 'o-user']);
  assert.match((await run('admin', ['stop'], { plugin: 'o-bank' }))[0]!, /`local\/o-user` needs it and stops too/);
  assert.deepEqual(running(), []);
  assert.match((await run('admin', ['start'], { plugin: 'o-bank' }, ADMIN)).at(-1)!, /Dependent plugins also started:\\n`local\/o-user`/);
  assert.deepEqual(running(), ['o-bank', 'o-user']);
});

test('a dependent an admin stopped stays stopped when its provider restarts', async () => {
  await write('q-bank');
  await write('q-user', { requires: { 'q-bank': '1' } });
  await up('local/q-user', 'local/q-bank');
  await run('admin', ['stop'], { plugin: 'q-user' });
  await run('admin', ['stop'], { plugin: 'q-bank' });
  await run('admin', ['start'], { plugin: 'q-bank' });
  assert.deepEqual(running(), ['q-bank']);
  assert.ok((await repos.stoppedPlugins()).has('local/q-user'));
  await run('admin', ['start'], { plugin: 'q-user' });
  assert.deepEqual(running(), ['q-bank', 'q-user']);
});

test('changing a provider’s id restarts its dependents with it', async () => {
  await write('i-bank');
  await write('i-user', { requires: { 'i-bank': '1' } });
  await up('local/i-user', 'local/i-bank');
  g.log = [];
  const said = await run('root', ['id'], { plugin: 'i-bank', id: 'i-vault' });
  assert.match(said[0]!, /`local\/i-user` uses it: stopped and started again/);
  assert.deepEqual(running(), ['i-bank', 'i-user']);
  assert.deepEqual(
    g.log.filter((l: string) => /stop|factory/.test(l)),
    ['i-user stop', 'i-bank stop', 'i-bank factory', 'i-user factory'],
  );
});

test('update preview: says which enabled plugins lose one they require, once', () => {
  const p = (path: string, version: string, requires?: Record<string, string>) => ({
    path,
    meta: { id: path, title: path, version, hasDependencies: false, ...(requires ? { requires } : {}) },
  });
  const user = p('user', '1.0.0', { bank: '^1' });
  const on = new Set(['user', 'bank']);
  assert.match(brokenByUpdate([user, p('bank', '1.0.0')], [user, p('bank', '2.0.0')], on)[0]!, /`user` won't load.*will be v2\.0\.0/);
  assert.match(brokenByUpdate([user, p('bank', '1.0.0')], [user], on)[0]!, /nothing enabled provides/);
  assert.deepEqual(brokenByUpdate([user, p('bank', '1.0.0')], [user, p('bank', '1.9.0')], on), []);
  assert.deepEqual(brokenByUpdate([user, p('bank', '3.0.0')], [user, p('bank', '2.0.0')], on), [], 'broken already');
  assert.deepEqual(brokenByUpdate([user, p('bank', '1.0.0')], [user], new Set(['bank'])), [], 'not enabled');
});

// Last: it aborts every plugin's signal.
test('shutdown: dependents’ stop hooks first, and they can still call the provider; refused after its own', async () => {
  await write('z-bank', { body: `exports: { flush: async () => void g.log.push('flushed') },` });
  await write('z-user', {
    requires: { 'z-bank': '1' },
    body: `stop: async () => { await new Promise((r) => setTimeout(r, 30)); await bot.plugin('z-bank').flush(); g.log.push('z-user stop'); },`,
  });
  await up('local/z-user', 'local/z-bank');
  g.log = [];
  const api = g.bots['z-user'].plugin('z-bank');
  await stopPlugins();
  assert.deepEqual(g.log, ['flushed', 'z-user stop', 'z-bank stop']);
  await assert.rejects(api.flush(), /was stopped/);
});
