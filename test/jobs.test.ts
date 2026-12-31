import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, type TestContext, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import type { Job, JobHandler } from '../src/plugin.js';

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-jobs-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
const { migrate, openDb, setDb, db: database } = await import('../src/db/index.js');
const jobs = await import('../src/jobs.js');
const { newLoad, beginStop, closeLoad, PluginStoppedError } = await import('../src/guard.js');
const { botApiFor } = await import('../src/api.js');
const { setSetting, unsetSetting } = await import('../src/settings.js');
const { coreSettings } = await import('../src/core-settings.js');

let conn: Awaited<ReturnType<typeof openDb>>;
before(async () => {
  conn = openDb(process.env.TEST_DATABASE_URL ?? 'sqlite::memory:');
  await migrate(conn);
  countQueries();
  setDb(conn);
});
after(async () => {
  setDb(null);
  await conn.destroy();
});
beforeEach(async () => {
  jobs.resetJobs();
  await database().deleteFrom('timers').execute();
});

const client = {} as Client;
const START = Date.UTC(2026, 0, 1, 0, 0, 0); // a Thursday, midnight UTC

/** Fake time; log lines collected (console is silenced). */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  // Wind down under this test's fake timers: a timer left for the next test's would clash with its ids.
  t.after(async () => {
    jobs.stopJobs();
    await settle();
  });
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const)
    t.mock.method(console, level, (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  return { lines, advance: (ms: number) => t.mock.timers.tick(ms) };
}

/** Queries on their way to the database, or back. */
let queries = 0;
function countQueries() {
  const executor = conn.getExecutor();
  const real = executor.executeQuery.bind(executor);
  executor.executeQuery = async (...args) => {
    queries++;
    try {
      return await real(...args);
    } finally {
      queries--;
    }
  };
}

/**
 * Let I/O and promises settle: until no query has been running for 30 turns of the event loop (setImmediate isn't faked).
 * Not for a fixed time: a database can always be slower than that.
 */
const settle = async () => {
  for (let quiet = 0; quiet < 30; quiet = queries ? 0 : quiet + 1) await new Promise((r) => setImmediate(r));
};

/** A loaded plugin with these handlers, its setup done, the scheduler started. Returns its bot.jobs. */
function plugin(id: string, handlers: Record<string, JobHandler>, { ready = true } = {}) {
  const load = newLoad(`local/${id}`);
  jobs.attachJobs(id, `local/${id}`, load, handlers);
  if (ready) jobs.jobsReady(id, client);
  jobs.startJobs(client);
  return { load, api: jobs.jobsFor(id, `local/${id}`) };
}

const opts = { maxLate: Number.POSITIVE_INFINITY, ifInterrupted: 'rerun' as const };

test('schedule refuses what it must: missing maxLate/ifInterrupted, two times, unknown names, short every, bad cron, zone, key, payload', async (t) => {
  setup(t);
  const { api } = plugin('v', { ok: async () => {} });
  const refuse = (o: object, re: RegExp, name = 'ok') => assert.rejects(api.schedule(name, o as never), re);
  await refuse({ in: 10_000, ifInterrupted: 'rerun' }, /maxLate. is required/);
  await refuse({ in: 10_000, maxLate: 0 }, /ifInterrupted. is required/);
  await refuse({ in: 10_000, every: 60_000, ...opts }, /exactly one of/);
  await refuse({ ...opts }, /exactly one of/);
  await refuse({ in: 10_000, ...opts }, /no job handler named "nope"/, 'nope');
  await refuse({ every: 30_000, ...opts }, /at least 60 seconds/);
  await refuse({ cron: 'not a cron', ...opts }, /isn't a valid five-field/);
  await refuse({ cron: '0 12 * * *', timezone: 'Mars/Base', ...opts }, /isn't a time zone/);
  await refuse({ in: 10_000, key: '', ...opts }, /1 to 100 characters/);
  await refuse({ in: 10_000, key: 'a\nb', ...opts }, /no control characters/);
  await refuse({ in: 10_000, key: 'x'.repeat(101), ...opts }, /1 to 100/);
  await refuse({ in: 10_000, payload: 'x'.repeat(17 * 1024), ...opts }, /over 16 KB/);
  assert.equal((await api.list()).length, 0);
});

test('a one-shot runs when due, with its payload, and is deleted; a key replaces; cancel, get, list', async (t) => {
  const { advance } = setup(t);
  const seen: Job[] = [];
  const { api } = plugin('once', { remind: async (job) => void seen.push(job) });
  const key = await api.schedule('remind', { in: 60_000, payload: { text: 'hi' }, key: 'r:1', ...opts });
  assert.equal(key, 'r:1');
  await api.schedule('remind', { in: 120_000, payload: { text: 'replaced' }, key: 'r:1', ...opts });
  await api.schedule('remind', { in: 30_000, key: 'other', ...opts });
  assert.deepEqual(
    (await api.list('r:')).map((j) => j.key),
    ['r:1'],
  );
  assert.equal((await api.get('r:1'))?.dueAt.getTime(), START + 120_000);
  assert.equal(await api.cancel('other'), true);
  assert.equal(await api.cancel('other'), false);
  advance(60_000);
  await settle();
  assert.equal(seen.length, 0, 'the replaced time is the one that counts');
  advance(60_000);
  await settle();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.payload, { text: 'replaced' });
  assert.equal(seen[0]!.late, 0);
  assert.equal(await api.get('r:1'), null);
  assert.equal((await database().selectFrom('timers').selectAll().where('kind', '=', 'job').execute()).length, 0);
});

test('a delay under 5 s is raised to 5 s (warned once per load); a self-rescheduling handler runs every 5 s, not in a loop', async (t) => {
  const { advance, lines } = setup(t);
  let runs = 0;
  const { api } = plugin('loop', {
    again: async () => {
      runs++;
      await api.schedule('again', { in: 0, key: 'loop', ...opts });
    },
  });
  await api.schedule('again', { in: 0, key: 'loop', ...opts });
  assert.equal((await api.get('loop'))?.dueAt.getTime(), START + 5_000);
  for (let i = 0; i < 4; i++) {
    advance(5_000);
    await settle();
  }
  assert.equal(runs, 4);
  assert.equal(lines.filter((l) => l.includes('sooner than 5 s')).length, 1);
});

test('every: counted from the scheduled time (no drift); a throw is logged and the repeat carries on', async (t) => {
  const { advance, lines } = setup(t);
  const at: number[] = [];
  const { api } = plugin('rep', {
    tick: async (job) => {
      at.push(job.dueAt.getTime());
      if (at.length === 2) throw new Error('second one broke');
    },
  });
  await api.schedule('tick', { every: 60_000, key: 't', ...opts });
  for (let i = 0; i < 3; i++) {
    advance(60_000);
    await settle();
  }
  assert.deepEqual(at, [START + 60_000, START + 120_000, START + 180_000]);
  assert.ok(lines.some((l) => l.includes('Job t (tick) failed')));
  assert.equal((await api.get('t'))?.dueAt.getTime(), START + 240_000);
});

test('cron: read in core.timezone when the job names none, at each computation', async (t) => {
  const { advance } = setup(t);
  const ran: number[] = [];
  const { api } = plugin('cron', { noon: async (job) => void ran.push(job.dueAt.getTime()) });
  await api.schedule('noon', { cron: '0 12 * * *', key: 'n', ...opts });
  await api.schedule('noon', { cron: '0 12 * * *', key: 'fixed', timezone: 'America/New_York', ...opts });
  assert.equal((await api.get('n'))?.dueAt.getTime(), START + 12 * 3_600_000, 'noon UTC');
  assert.equal((await api.get('fixed'))?.dueAt.getTime(), START + 17 * 3_600_000, 'noon in New York');
  await setSetting('core', 'timezone', 'Asia/Tokyo', 'test');
  try {
    advance(12 * 3_600_000);
    await settle();
    assert.deepEqual(ran, [START + 12 * 3_600_000]);
    // The next noon is Tokyo's: 03:00 UTC.
    assert.equal((await api.get('n'))?.dueAt.getTime(), START + 27 * 3_600_000);
  } finally {
    await unsetSetting('core', 'timezone', 'test');
  }
});

test('after downtime: one run for the gap (late), maxLate skips what is too late, a repeat moves to its next slot', async (t) => {
  const { advance, lines } = setup(t);
  const first = plugin('down', { go: async () => {} });
  await first.api.schedule('go', { in: 60_000, key: 'lenient', ...opts });
  await first.api.schedule('go', { in: 60_000, key: 'strict', maxLate: 1_000, ifInterrupted: 'rerun' });
  await first.api.schedule('go', { every: 3_600_000, key: 'hourly', ...opts });
  // The bot is down for 10 hours.
  jobs.resetJobs();
  advance(10 * 3_600_000);
  await jobs.loadJobs();
  const seen: Job[] = [];
  const { api } = plugin('down', { go: async (job) => void seen.push(job) });
  advance(0);
  await settle();
  assert.deepEqual(seen.map((j) => j.key).sort(), ['hourly', 'lenient']);
  assert.equal(seen.find((j) => j.key === 'lenient')!.late, 10 * 3_600_000 - 60_000);
  assert.equal(await api.get('strict'), null, 'too late: deleted');
  assert.equal((await api.get('hourly'))?.dueAt.getTime(), START + 11 * 3_600_000, 'the next slot, not the missed ones');
  advance(3_000);
  await settle();
  assert.equal(lines.filter((l) => l.includes('Skipped 1 job: too late')).length, 1);
});

test('a stored job whose repeat is neither an interval nor a cron is skipped, not run once; `every` is shown in days or seconds', async (t) => {
  const { advance, lines } = setup(t);
  const seen: string[] = [];
  const { api } = plugin('bad', { go: async (job) => void seen.push(job.key) });
  for (const key of ['word']) await api.schedule('go', { in: 60_000, key, ...opts });
  await api.schedule('go', { every: 86_400_000, key: 'daily', ...opts });
  await api.schedule('go', { every: 90_000, key: 'short', ...opts });
  const set = (key: string, repeat: string) =>
    database().updateTable('timers').set({ repeat }).where('key', '=', `job:bad:${key}`).execute();
  await set('word', 'weekly');
  await jobs.loadJobs();
  assert.equal(lines.filter((l) => l.includes("doesn't read back")).length, 1);
  assert.deepEqual(
    jobs.jobsOf('bad').map((j) => [j.key, j.repeat]),
    [
      ['short', 'every 90s'],
      ['daily', 'every 1d'],
    ],
  );
  jobs.startJobs(client);
  advance(60_000);
  await settle();
  assert.deepEqual(seen, []);
});

test('cut off by a crash: rerun runs again, skip is dropped, three interruptions give up (kept, shown, warned once)', async (t) => {
  const { advance, lines } = setup(t);
  const first = plugin('crash', { go: async () => {} });
  await first.api.schedule('go', { in: 60_000, key: 'again', ...opts });
  await first.api.schedule('go', { in: 60_000, key: 'drop', maxLate: Number.POSITIVE_INFINITY, ifInterrupted: 'skip' });
  await first.api.schedule('go', { in: 60_000, key: 'doomed', ...opts });
  // Claimed and never finished: the bot died mid-run (doomed for the third time).
  const claimed = new Date(START + 60_000).toISOString();
  await database()
    .updateTable('timers')
    .set({ running_at: claimed, attempts: 1 })
    .where('key', 'in', ['job:crash:again', 'job:crash:drop'])
    .execute();
  await database().updateTable('timers').set({ running_at: claimed, attempts: 3 }).where('key', '=', 'job:crash:doomed').execute();
  jobs.resetJobs();
  advance(120_000);
  await jobs.loadJobs();
  const seen: string[] = [];
  const { api } = plugin('crash', { go: async (job) => void seen.push(job.key) });
  advance(0);
  await settle();
  assert.deepEqual(seen, ['again']);
  assert.equal(await api.get('drop'), null);
  assert.equal((await api.get('doomed'))?.gaveUp, true, 'kept, and its plugin can tell');
  assert.equal((await api.get('again'))?.gaveUp ?? false, false);
  assert.equal(jobs.jobsOf('crash').find((j) => j.key === 'doomed')?.state, 'gaveUp');
  assert.equal(jobs.jobsSummary().find((s) => s.id === 'crash')?.gaveUp, 1);
  assert.equal(lines.filter((l) => l.includes('Gave up on 1 job cut')).length, 1);
});

test('a run ended by a stop is interrupted, not finished: rerun keeps it due, skip moves on, neither counts or errors', async (t) => {
  const { advance, lines } = setup(t);
  const handlers = {
    wait: (job: Job) =>
      new Promise<void>((_, reject) => job.signal.addEventListener('abort', () => reject(job.signal.reason), { once: true })),
  };
  const { load, api } = plugin('cut', handlers);
  await api.schedule('wait', { in: 60_000, key: 'again', ...opts });
  await api.schedule('wait', { in: 60_000, key: 'drop', maxLate: Number.POSITIVE_INFINITY, ifInterrupted: 'skip' });
  await api.schedule('wait', { every: 3_600_000, key: 'hourly', maxLate: Number.POSITIVE_INFINITY, ifInterrupted: 'skip' });
  advance(60_000);
  await settle();
  assert.equal(jobs.jobsOf('cut').filter((j) => j.state === 'running').length, 2);
  closeLoad(load, 'the plugin was stopped');
  jobs.detachJobs('cut', load);
  await settle();
  const rows = await database().selectFrom('timers').selectAll().where('owner', '=', 'cut').orderBy('key').execute();
  assert.deepEqual(
    rows.map((r) => [r.key, r.due_at, r.running_at, r.attempts]),
    [
      ['job:cut:again', new Date(START + 60_000).toISOString(), null, 0],
      ['job:cut:hourly', new Date(START + 3_600_000).toISOString(), null, 0],
    ],
  );
  assert.ok(!lines.some((l) => l.includes('failed')), 'not logged as a failure');
  assert.equal(lines.filter((l) => l.includes('was stopped before it finished')).length, 2);
});

test('a stop that begins while a run is being claimed: the run doesn’t start, the job stays due', async (t) => {
  const { advance } = setup(t);
  const seen: string[] = [];
  const { load, api } = plugin('race', { go: async (job) => void seen.push(job.key) });
  await api.schedule('go', { in: 60_000, key: 'a', ...opts });
  advance(60_000); // the claim's write is under way
  beginStop(load, 'the plugin was stopped');
  await settle();
  const read = () => database().selectFrom('timers').selectAll().where('key', '=', 'job:race:a').executeTakeFirstOrThrow();
  let row = await read();
  // The claim, then its undo: two writes, which a slow database may need longer for than settle gives.
  for (let i = 0; i < 50 && row.running_at !== null; i++) {
    await settle();
    row = await read();
  }
  assert.deepEqual(seen, []);
  assert.equal(row.running_at, null);
  assert.equal(row.attempts, 0);
  assert.equal(jobs.jobsOf('race')[0]?.state, 'idle');
});

test('a stored row that doesn’t read back is skipped with a warning; the rest load', async (t) => {
  const { lines } = setup(t);
  const { api } = plugin('rows', { go: async () => {} });
  await api.schedule('go', { in: 60_000, key: 'good', ...opts });
  await api.schedule('go', { in: 60_000, key: 'bad', ...opts });
  await database().updateTable('timers').set({ options: '{not json' }).where('key', '=', 'job:rows:bad').execute();
  jobs.resetJobs();
  await jobs.loadJobs();
  const again = plugin('rows', { go: async () => {} });
  assert.ok(await again.api.get('good'));
  assert.equal(await again.api.get('bad'), null);
  assert.equal(lines.filter((l) => l.includes('Skipped stored job job:rows:bad')).length, 1);
});

test('a stored cron, time zone or interval that no longer parses: startup goes on, the job is kept, shown and not run', async (t) => {
  const { advance, lines } = setup(t);
  const first = plugin('stale', { go: async () => {} });
  const cron = { cron: '0 12 * * *', maxLate: Number.POSITIVE_INFINITY };
  for (const key of ['cron', 'zone', 'every', 'cut']) await first.api.schedule('go', { ...cron, key, ifInterrupted: 'skip' });
  await first.api.schedule('go', { ...cron, key: 'good', ifInterrupted: 'skip' });
  const set = (key: string, values: object) => database().updateTable('timers').set(values).where('key', '=', `job:stale:${key}`).execute();
  await set('cron', { repeat: 'cron:61 * * * *' });
  await set('zone', { options: JSON.stringify({ maxLate: null, ifInterrupted: 'skip', timezone: 'Mars/Base' }) });
  await set('every', { repeat: 'every:soon' });
  // Cut off while running: the next slot is worked out while starting.
  await set('cut', { repeat: 'cron:nonsense', running_at: new Date(START).toISOString(), attempts: 1 });
  jobs.resetJobs();
  await jobs.loadJobs();
  const ran: string[] = [];
  const { api } = plugin('stale', { go: async (job) => void ran.push(job.key) });
  advance(12 * 3_600_000);
  await settle();
  assert.deepEqual(ran, ['good']);
  for (const key of ['cron', 'zone', 'every', 'cut']) {
    assert.equal(jobs.jobsOf('stale').find((j) => j.key === key)?.state, 'broken', key);
    assert.equal(lines.filter((l) => l.includes(`job ${key} of stale`)).length, 1, `${key}: said once`);
  }
  assert.equal(jobs.jobsSummary().find((s) => s.id === 'stale')?.broken, 4);
  assert.equal((await database().selectFrom('timers').select('key').where('owner', '=', 'stale').execute()).length, 5, 'none deleted');
  // Scheduling it again repairs it.
  await api.schedule('go', { in: 60_000, key: 'cron', ...opts });
  advance(60_000);
  await settle();
  assert.deepEqual(ran, ['good', 'cron']);
});

test('a time zone that stops parsing while the bot runs: the job runs once, then waits instead of looping', async (t) => {
  const { advance, lines } = setup(t);
  const ran: string[] = [];
  const { api } = plugin('drift', { go: async (job) => void ran.push(job.key) });
  await api.schedule('go', { cron: '* * * * *', key: 'k', ...opts });
  await api.schedule('go', { cron: '* * * * *', key: 'late', maxLate: 0, ifInterrupted: 'skip' });
  // As if the zone had left the time zone database.
  t.mock.method(coreSettings, 'timezone', () => 'Mars/Base');
  advance(60_000);
  await settle();
  advance(120_000);
  await settle();
  assert.deepEqual(ran.sort(), ['k', 'late']);
  assert.ok(jobs.jobsOf('drift').every((j) => j.state === 'broken'));
  assert.equal(lines.filter((l) => l.includes('of drift')).length, 2);
  const rows = await database().selectFrom('timers').selectAll().where('owner', '=', 'drift').execute();
  assert.deepEqual(
    rows.map((r) => [r.running_at, r.attempts]),
    [
      [null, 0],
      [null, 0],
    ],
    'not left claimed',
  );
});

test('jobs of a guild the bot left wait, without spinning the timer; back in it, they run or are too late', async (t) => {
  const { advance } = setup(t);
  const { trackGuilds, syncGuilds } = await import('../src/guilds.js');
  const [LEFT, STAYED] = ['801', '802'];
  const gateway = Object.assign(new EventEmitter(), { guilds: new Map() });
  trackGuilds(gateway as unknown as Client, jobs.rearmJobs);
  await syncGuilds([{ id: LEFT }, { id: STAYED }]);
  const ran: string[] = [];
  const { api } = plugin('gone', { go: async (job) => void ran.push(job.key) });
  await api.schedule('go', { in: 60_000, key: 'waits', guildId: LEFT, ...opts });
  await api.schedule('go', { in: 60_000, key: 'late', guildId: LEFT, maxLate: 1_000, ifInterrupted: 'rerun' });
  await api.schedule('go', { in: 60_000, key: 'other', guildId: STAYED, ...opts });
  gateway.emit(Events.GuildDelete, { id: LEFT });
  const timers = t.mock.method(globalThis, 'setTimeout');
  advance(60_000);
  await settle();
  assert.deepEqual(ran, ['other']);
  assert.ok(jobs.jobsOf('gone').every((j) => j.left && j.held));
  const armed = timers.mock.callCount();
  advance(600_000);
  await settle();
  assert.equal(timers.mock.callCount(), armed, 'nothing armed for them');
  gateway.emit(Events.GuildCreate, { id: LEFT });
  advance(1);
  await settle();
  assert.deepEqual(ran, ['other', 'waits']);
  assert.equal(await api.get('late'), null);
  await database().deleteFrom('guilds').execute();
});

test('maxLate: 0 runs a job a timer fires a little late (real timers)', async () => {
  const seen: string[] = [];
  // Due in a moment, so that storing and loading them isn't what makes them late.
  const soon = Date.now() + 500;
  await database()
    .insertInto('timers')
    .values(
      [0, 1, 2, 3, 4].map((i) => ({
        key: `job:exact:k${i}`,
        kind: 'job',
        owner: 'exact',
        guild_id: '',
        due_at: new Date(soon + i).toISOString(),
        payload: 'null',
        name: 'go',
        repeat: '',
        options: JSON.stringify({ maxLate: 0, ifInterrupted: 'rerun' }),
        running_at: null,
        attempts: 0,
      })),
    )
    .execute();
  await jobs.loadJobs();
  plugin('exact', { go: async (job) => void seen.push(job.key) });
  try {
    const until = Date.now() + 5_000;
    while (seen.length < 5 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  } finally {
    jobs.stopJobs();
  }
  assert.deepEqual(seen.sort(), ['k0', 'k1', 'k2', 'k3', 'k4']);
});

test('at most 4 of a plugin’s jobs run at once; the rest wait and run in due order', async (t) => {
  const { advance } = setup(t);
  let running = 0;
  let most = 0;
  const order: string[] = [];
  const gates: (() => void)[] = [];
  const { api } = plugin('busy', {
    slow: async (job) => {
      running++;
      most = Math.max(most, running);
      order.push(job.key);
      await new Promise<void>((r) => gates.push(r));
      running--;
    },
  });
  for (let i = 0; i < 10; i++) await api.schedule('slow', { at: START + 60_000 + i, key: `k${i}`, ...opts });
  advance(60_100);
  await settle();
  assert.equal(running, 4);
  assert.equal(jobs.jobsSummary().find((s) => s.id === 'busy')?.waiting, 6);
  while (order.length < 10 || gates.length) {
    gates.shift()?.();
    await settle();
  }
  assert.equal(most, 4);
  // The first four start together (their claims finish in any order); the rest one by one, in due order.
  assert.deepEqual(order.slice(0, 4).sort(), ['k0', 'k1', 'k2', 'k3']);
  assert.deepEqual(order.slice(4), ['k4', 'k5', 'k6', 'k7', 'k8', 'k9']);
});

test('a plugin not ready, stopping or stopped runs nothing; its jobs wait and run once it is back', async (t) => {
  const { advance } = setup(t);
  const seen: string[] = [];
  const handlers = { go: async (job: Job) => void seen.push(job.key) };
  const first = plugin('away', handlers, { ready: false });
  await first.api.schedule('go', { in: 60_000, key: 'a', ...opts });
  advance(60_000);
  await settle();
  assert.deepEqual(seen, [], 'setup not run yet');
  beginStop(first.load, 'the plugin was stopped');
  jobs.jobsReady('away', client);
  advance(1_000);
  await settle();
  assert.deepEqual(seen, [], 'stopping');
  closeLoad(first.load, 'the plugin was stopped');
  jobs.detachJobs('away', first.load);
  plugin('away', handlers);
  advance(0);
  await settle();
  assert.deepEqual(seen, ['a']);
});

test('a job without a handler in this version waits, warned once and shown', async (t) => {
  const { lines } = setup(t);
  const first = plugin('old', { gone: async () => {}, kept: async () => {} });
  await first.api.schedule('gone', { in: 60_000, key: 'x', ...opts });
  await first.api.schedule('gone', { in: 60_000, key: 'y', ...opts });
  jobs.detachJobs('old', first.load);
  plugin('old', { kept: async () => {} });
  assert.equal(lines.filter((l) => l.includes('2 jobs waiting, with no handler')).length, 1);
  assert.equal(jobs.jobsSummary().find((s) => s.id === 'old')?.noHandler, 2);
});

test('the 10,000-job cap refuses new keys (warned once), but a key already stored can still be replaced', async (t) => {
  const { lines } = setup(t);
  const { api } = plugin('cap', { go: async () => {} });
  const rows = Array.from({ length: jobs.MAX_JOBS }, (_, i) => ({
    key: `job:cap:k${i}`,
    kind: 'job',
    owner: 'cap',
    guild_id: '',
    due_at: new Date(START + 86_400_000).toISOString(),
    payload: 'null',
    name: 'go',
    options: JSON.stringify({ maxLate: null, ifInterrupted: 'rerun' }),
  }));
  for (let i = 0; i < rows.length; i += 500)
    await database()
      .insertInto('timers')
      .values(rows.slice(i, i + 500))
      .execute();
  await jobs.loadJobs();
  await assert.rejects(api.schedule('go', { in: 60_000, ...opts }), /has 10000 jobs/);
  await assert.rejects(api.schedule('go', { in: 60_000, ...opts }), /has 10000 jobs/);
  assert.equal(lines.filter((l) => l.includes('new ones are refused')).length, 1);
  await api.schedule('go', { in: 60_000, key: 'k0', ...opts });
});

test('bot.jobs is refused once the load is closed', async (t) => {
  setup(t);
  const load = newLoad('local/closed');
  jobs.attachJobs('closed', 'local/closed', load, { go: async () => {} });
  const bot = botApiFor('local/closed', 'closed', load);
  closeLoad(load, 'the plugin was stopped');
  assert.throws(() => bot.jobs.schedule('go', { in: 60_000, ...opts }), PluginStoppedError);
});

test('a run past 5 minutes is warned about once, and shown as running', async (t) => {
  const { advance, lines } = setup(t);
  let release = () => {};
  const { api } = plugin('slow', {
    hang: async () => {
      await new Promise<void>((r) => (release = r));
    },
  });
  await api.schedule('hang', { in: 60_000, key: 'h', ...opts });
  await api.schedule('hang', { in: 60_000, key: 'h2', ...opts });
  advance(60_000);
  await settle();
  advance(5 * 60_000);
  await settle();
  assert.equal(lines.filter((l) => l.includes('running for over 5 minutes')).length, 1);
  assert.equal(jobs.jobsOf('slow').find((j) => j.key === 'h')?.state, 'running');
  release();
  await settle();
});

test('deleting data takes jobs out at once: idle and queued ones never run; a running one finishes and leaves no row; restore puts them back', async (t) => {
  const { advance } = setup(t);
  const U = '100000000000000077';
  const ran: string[] = [];
  let finish = () => {};
  const { api } = plugin('forget', {
    quick: async (job) => void ran.push(job.key),
    slow: (job) => {
      ran.push(job.key);
      return new Promise<void>((r) => (finish = r));
    },
  });
  const rows = async () => (await database().selectFrom('timers').select(['key', 'user_id']).orderBy('key').execute()).map((r) => r.key);
  await assert.rejects(api.schedule('quick', { in: 10_000, userId: 'me', ...opts }), /userId/);
  await api.schedule('slow', { every: 60_000, key: 'slow', userId: U, ...opts });
  await api.schedule('quick', { in: 120_000, key: 'mine', userId: U, ...opts });
  await api.schedule('quick', { in: 120_000, key: 'other', ...opts });
  assert.equal((await api.get('mine'))?.userId, U);
  assert.equal((await api.get('other'))?.userId, null);
  advance(60_000);
  await settle();
  assert.deepEqual(ran, ['slow']);

  // As the deletion does, while `slow` runs: memory, then the rows.
  const dropped = jobs.dropJobs((j) => j.userId === U);
  assert.equal(dropped.running, true);
  await database().deleteFrom('timers').where('user_id', '=', U).execute();
  finish();
  await settle();
  advance(120_000);
  await settle();
  assert.deepEqual(ran, ['slow', 'other']);
  assert.deepEqual(await rows(), [], 'the running one was not scheduled again');

  // It failed: everything goes on as it was.
  await api.schedule('quick', { in: 60_000, key: 'kept', userId: U, ...opts });
  const back = jobs.dropJobs((j) => j.userId === U);
  assert.equal(await api.get('kept'), null);
  await back.restore();
  advance(60_000);
  await settle();
  assert.equal(ran.at(-1), 'kept');
});

test('a job cancelled while it is being claimed leaves no row behind', async (t) => {
  const { advance } = setup(t);
  let runs = 0;
  const { api } = plugin('claim', { go: async () => void runs++ });
  await api.schedule('go', { in: 10_000, key: 'k', ...opts });
  advance(10_000); // it starts: the claim is being written
  await api.cancel('k');
  await settle();
  assert.equal(runs, 0);
  assert.equal((await database().selectFrom('timers').selectAll().execute()).length, 0);
});
