import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.js';

// See repos.test.ts: BARISTA_PLUGINS_DIR first, then dynamic imports.
process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-crash-guard-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { guardCrashLoop, installCrashHandlers } = await import('../src/crash-guard.js');
const { recordCrash, REJECTION_GAP_MS } = await import('../src/crashes.js');
const { newLoad, runAs } = await import('../src/guard.js');
const { createStore } = await import('../src/store.js');
const { enabledPaths } = await import('../src/repos.js');
const config = await import('../src/config.js');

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

test('at startup: a plugin that crashed the bot 3 times is disabled, audited and reported; one no longer enabled is left alone', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const now = Date.now();
  await db.insertInto('plugins_enabled').values({ path: 'local/bad', enabled_at: 'x', enabled_by: 't' }).execute();
  for (const via of ['stack', 'context', 'context'] as const) await recordCrash('local/bad', via, now - 1000);
  for (let i = 0; i < 3; i++) await recordCrash('local/gone', 'stack', now - 1000);
  await guardCrashLoop();
  assert.ok(!(await enabledPaths()).has('local/bad'));
  const row = await db.selectFrom('audit_log').selectAll().where('action', '=', 'plugin.disable').executeTakeFirstOrThrow();
  assert.equal(row.target, 'local/bad');
  assert.deepEqual(JSON.parse(row.details!), { by: 'crash guard', crashes: 3, traced: 1 });
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /local\/bad: it crashed the bot 3 times .*1 traced by stack frames, 2 inferred/);
  assert.equal(config.safeMode, false);
});

test('an unhandled rejection: the bot goes on; it counts against its plugin, a burst once; nobody’s counts for nothing', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const exit = t.mock.method(process, 'exit', () => {});
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const events = ['unhandledRejection', 'uncaughtException'] as const;
  const before = events.map((e) => process.listeners(e as 'uncaughtException'));
  installCrashHandlers();
  const added = events.map((e, i) => process.listeners(e as 'uncaughtException').filter((l) => !before[i]!.includes(l)));
  const rejected = added[0]![0] as unknown as (reason: unknown) => Promise<void>;
  t.after(() => {
    for (const [i, e] of events.entries()) for (const l of added[i]!) process.removeListener(e, l);
  });
  const stored = async () => (await createStore('core').get<{ plugin: string }[]>('crashes')) ?? [];

  for (let i = 0; i < 3; i++) await rejected(new Error('nobody’s'));
  assert.deepEqual(await stored(), []);

  await db.insertInto('plugins_enabled').values({ path: 'local/leaky', enabled_at: 'x', enabled_by: 't' }).execute();
  const load = newLoad('local/leaky');
  const leak = () => runAs(load, () => rejected(new Error('leaked')));
  await Promise.all([leak(), leak(), leak(), leak()]);
  assert.equal((await stored()).length, 1, 'one fault, many promises');
  await guardCrashLoop();
  assert.ok((await enabledPaths()).has('local/leaky'));
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(REJECTION_GAP_MS);
    await leak();
  }
  assert.equal(exit.mock.callCount(), 0);
  assert.equal(errors.mock.callCount(), 3 + 4 + 2, 'each is logged');
  await guardCrashLoop();
  assert.ok(!(await enabledPaths()).has('local/leaky'), 'three within the window: disabled at the next start');
  assert.match(String(errors.mock.calls.at(-1)!.arguments[0]), /local\/leaky: it left 3 errors unhandled within 10 minutes/);
  const row = await db.selectFrom('audit_log').selectAll().where('target', '=', 'local/leaky').executeTakeFirstOrThrow();
  assert.deepEqual(JSON.parse(row.details), { by: 'crash guard', crashes: 0, rejections: 3, traced: 0 });
});

test('at startup: 3 crashes not traced to a plugin start the bot in safe mode', async () => {
  for (let i = 0; i < 3; i++) await recordCrash(null);
  await guardCrashLoop();
  assert.equal(config.safeMode, true);
  assert.match(config.safeModeReason, /crashed 3 times/);
});
