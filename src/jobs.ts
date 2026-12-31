import { randomBytes } from 'node:crypto';
import type { Client } from '@fluxerjs/core';
import { Cron } from 'croner';
import { isId } from './checks.js';
import { humanDuration } from './cooldown.js';
import { coreSettings } from './core-settings.js';
import { db } from './db/index.js';
import { type PluginLoad, runAs, runSignal } from './guard.js';
import { hasLeft } from './guilds.js';
import { createLogger, type Logger } from './logger.js';
import type { Job, JobHandler, JobInfo, JobOptions } from './plugin.js';
import type { Json } from './store.js';
import { offIn } from './rules.js';
import { timeZoneName } from './settings.js';
import { plural } from './text.js';

/*
 * Scheduled jobs: handlers are code (a plugin's `jobs`), jobs are data (`timers` rows, kind 'job', owned by the
 * plugin's id). All jobs are kept in memory, ordered by due time, with one timer for the soonest; the database
 * is what survives a restart. One bot process.
 *
 * A due job is queued for its plugin, which runs at most RUN_LIMIT at once, in due order. Before it starts:
 * too late for its maxLate → skipped. A run is claimed in the row (running_at, attempts), runs as the plugin's
 * load (a soft stop waits for it), and afterwards a one-shot is deleted and a repeating job moves to its next
 * slot in the future (never replaying what it missed). A row still claimed at startup was cut off: its
 * ifInterrupted says whether it runs again, and after MAX_INTERRUPTED it's given up (kept, shown, not run).
 * One whose next run can't be worked out (a cron or time zone that no longer parses) is broken: kept and shown, but not
 * run until it's scheduled again, or reads back at a later start.
 */

const log = createLogger('jobs');

export const RUN_LIMIT = 4;
export const MAX_JOBS = 10_000;
export const MIN_DELAY = 5_000;
export const MIN_EVERY = 60_000;
export const MAX_PAYLOAD = 16 * 1024;
export const MAX_INTERRUPTED = 3;
export const LONG_RUN = 5 * 60_000;
/** Lateness under this isn't late (a timer rarely fires in its exact millisecond). */
export const LATE_GRACE = 1_000;
const BACKLOG = { count: 100, ms: 5 * 60_000 };
/** setTimeout's longest delay (~24.8 days): later timers are re-armed. */
const MAX_TIMER = 2 ** 31 - 1;

type Repeat = { every: number } | { cron: string } | null;
type Stored = { maxLate: number | null; ifInterrupted: 'rerun' | 'skip'; timezone?: string };

type Entry = {
  rowKey: string;
  owner: string;
  key: string;
  name: string;
  guildId: string;
  userId: string;
  due: number;
  repeat: Repeat;
  options: Stored;
  payload: Json;
  attempts: number;
  state: 'idle' | 'queued' | 'running' | 'gaveUp' | 'broken';
  runningSince?: number;
  queuedAt?: number;
};

/** A loaded plugin's side of the scheduler. */
type Owner = {
  id: string;
  path: string;
  load: PluginLoad;
  handlers: Record<string, JobHandler>;
  /** Its setup has run: its jobs may run. */
  ready: boolean;
  queue: Entry[];
  running: Set<Entry>;
  /** Safeguard warnings given in this load (each kind once). */
  warned: Set<string>;
  log: Logger;
  skipBatch: number;
  skipTimer?: NodeJS.Timeout;
};

/** Counts since the bot started, by plugin id. */
type Stats = { skipped: number; gaveUp: number };

const entries = new Map<string, Entry>();
const owners = new Map<string, Owner>();
const stats = new Map<string, Stats>();
let client: Client | undefined;
let timer: NodeJS.Timeout | undefined;
let started = false;

const statsOf = (id: string) => {
  let s = stats.get(id);
  if (!s) stats.set(id, (s = { skipped: 0, gaveUp: 0 }));
  return s;
};
const rowKeyOf = (owner: string, key: string) => `job:${owner}:${key}`;
const repeatText = (r: Repeat) => (!r ? '' : 'every' in r ? `every:${r.every}` : `cron:${r.cron}`);
/** An interval or cron that doesn't parse is found out by nextSlot, and the job is kept as broken. */
function parseRepeat(text: string): Repeat {
  if (!text) return null;
  if (text.startsWith('every:')) return { every: Number(text.slice(6)) };
  if (text.startsWith('cron:')) return { cron: text.slice(5) };
  throw new Error(`"${text}" isn't a repeat`);
}

/** A cron expression's schedule in a time zone. Five fields (or a nickname such as @daily). */
const cronOf = (expression: string, timezone: string) => new Cron(expression, { timezone, paused: true, mode: '5-part' });

/** The zone a job's cron is read in: its own, else its guild's setting, else the bot-wide one. */
const zoneOf = (e: Pick<Entry, 'options' | 'guildId'>) => e.options.timezone ?? coreSettings.timezone(e.guildId || null);

/** A repeating job's next slot strictly after `now` (missed ones aren't replayed). Null: no more (a cron that ended). Throws if it can't be read. */
function nextSlot(e: Pick<Entry, 'repeat' | 'due' | 'options' | 'guildId'>, now: number): number | null {
  if (!e.repeat) return null;
  if ('every' in e.repeat) {
    const { every } = e.repeat;
    if (!(Number.isFinite(every) && every > 0)) throw new Error(`"${every}" isn't an interval`);
    const behind = Math.max(0, now - e.due);
    return e.due + (Math.floor(behind / every) + 1) * every;
  }
  return cronOf(e.repeat.cron, zoneOf(e)).nextRun(new Date(now))?.getTime() ?? null;
}

// --- Storage ---

async function save(e: Entry, runningAt: number | null = null) {
  const row = {
    key: e.rowKey,
    kind: 'job',
    owner: e.owner,
    guild_id: e.guildId,
    user_id: e.userId,
    due_at: new Date(e.due).toISOString(),
    payload: JSON.stringify(e.payload),
    name: e.name,
    repeat: repeatText(e.repeat),
    options: JSON.stringify(e.options),
    running_at: runningAt === null ? null : new Date(runningAt).toISOString(),
    attempts: e.attempts,
  };
  await db()
    .insertInto('timers')
    .values(row)
    .onConflict((oc) => oc.column('key').doUpdateSet({ ...row, key: undefined }))
    .execute();
}

const remove = (rowKey: string) => db().deleteFrom('timers').where('key', '=', rowKey).execute();

/** Startup: every stored job into memory. A row still claimed was cut off: rerun, skip, or give up. */
export async function loadJobs(now = Date.now()) {
  entries.clear();
  const rows = await db().selectFrom('timers').selectAll().where('kind', '=', 'job').execute();
  for (const row of rows) {
    let options: Stored;
    let payload: Json;
    let repeat: Repeat;
    try {
      options = JSON.parse(row.options) as Stored;
      payload = JSON.parse(row.payload) as Json;
      if (!options || (options.ifInterrupted !== 'rerun' && options.ifInterrupted !== 'skip')) throw new Error('bad options');
      repeat = parseRepeat(row.repeat);
      if (Number.isNaN(Date.parse(row.due_at))) throw new Error('bad due time');
    } catch (error) {
      log.warn(`Skipped stored job ${row.key} of ${row.owner}: it doesn't read back`, { error: String(error) });
      continue;
    }
    const e: Entry = {
      rowKey: row.key,
      owner: row.owner,
      key: row.key.slice(`job:${row.owner}:`.length),
      name: row.name,
      guildId: row.guild_id,
      userId: row.user_id,
      due: Date.parse(row.due_at),
      repeat,
      options,
      payload,
      attempts: row.attempts,
      state: 'idle',
    };
    entries.set(e.rowKey, e);
    try {
      nextSlot(e, now);
    } catch (error) {
      breakJob(e, error);
      continue;
    }
    if (row.running_at === null) continue;
    // Cut off by a crash or a kill.
    if (options.ifInterrupted === 'skip') {
      e.attempts = 0;
      if (!(await advance(e, now))) continue;
      await save(e).catch((error) => log.warn(`Couldn't update job ${e.key} of ${e.owner}`, { error: String(error) }));
    } else if (e.attempts >= MAX_INTERRUPTED) {
      e.state = 'gaveUp';
      statsOf(e.owner).gaveUp++;
    } else {
      await save(e).catch((error) => log.warn(`Couldn't update job ${e.key} of ${e.owner}`, { error: String(error) }));
    }
  }
}

/** When it runs next can't be worked out: it stays, unscheduled. */
function breakJob(e: Entry, error: unknown) {
  e.state = 'broken';
  log.error(
    `Can't schedule job ${e.key} of ${e.owner} (${repeatText(e.repeat)}): it's kept, but won't run until it's scheduled again`,
    error,
  );
}

/** After a run or a skip: a one-shot is deleted (false), a repeating job moves to its next slot, or is broken (true: store it). */
async function advance(e: Entry, now: number) {
  let next: number | null;
  try {
    next = nextSlot(e, now);
  } catch (error) {
    breakJob(e, error);
    return true;
  }
  if (next === null) {
    entries.delete(e.rowKey);
    await remove(e.rowKey).catch((error) => log.warn(`Couldn't delete job ${e.key} of ${e.owner}`, { error: String(error) }));
    return false;
  }
  e.due = next;
  return true;
}

// --- Plugins coming and going (loader.ts) ---

/** A plugin was loaded: its handlers are known (jobs don't run until `jobsReady`). */
export function attachJobs(id: string, path: string, load: PluginLoad, handlers: Record<string, JobHandler> | undefined) {
  owners.set(id, {
    id,
    path,
    load,
    handlers: handlers ?? {},
    ready: false,
    queue: [],
    running: new Set(),
    warned: new Set(),
    log: createLogger(path, 'plugin'),
    skipBatch: 0,
  });
}

/** Its setup has run: its jobs may run. Says once what it can't run. */
export function jobsReady(id: string, botClient: Client) {
  client = botClient;
  const owner = owners.get(id);
  if (!owner) return;
  owner.ready = true;
  const mine = [...entries.values()].filter((e) => e.owner === id);
  const orphans = mine.filter((e) => !owner.handlers[e.name]);
  if (orphans.length)
    once(owner, 'orphan', () =>
      owner.log.warn(
        `${plural(orphans.length, 'job')} waiting, with no handler in this version: ${orphans
          .slice(0, 5)
          .map((e) => `\`${e.key}\` (${e.name})`)
          .join(', ')}${orphans.length > 5 ? ', …' : ''}`,
      ),
    );
  const gaveUp = mine.filter((e) => e.state === 'gaveUp');
  if (gaveUp.length)
    once(owner, 'gaveUp', () =>
      owner.log.warn(
        `Gave up on ${plural(gaveUp.length, 'job')} cut off ${MAX_INTERRUPTED} times (did they take the bot down?): ${gaveUp
          .slice(0, 5)
          .map((e) => `\`${e.key}\` (${e.name})`)
          .join(', ')}`,
      ),
    );
  arm();
}

/** The plugin stopped: nothing more of it starts; running jobs finish (the stop waits for them). */
export function detachJobs(id: string, load: PluginLoad) {
  const owner = owners.get(id);
  if (!owner || owner.load !== load) return;
  owners.delete(id);
  for (const e of owner.queue) e.state = 'idle';
  owner.queue = [];
  clearTimeout(owner.skipTimer);
  flushSkips(owner);
  arm();
}

/** The first Ready: jobs may run from now on. */
export function startJobs(botClient: Client) {
  client = botClient;
  started = true;
  arm();
}

/** Shutdown: no more runs start. */
export function stopJobs() {
  started = false;
  clearTimeout(timer);
}

const once = (owner: Owner, kind: string, warn: () => void) => {
  if (owner.warned.has(kind)) return;
  owner.warned.add(kind);
  warn();
};

// --- Running ---

const runnable = (owner: Owner | undefined): owner is Owner =>
  !!owner && started && owner.ready && !owner.load.stopping && !owner.load.signal.aborted && owners.get(owner.id) === owner;

/** Its guild has the plugin off, or the bot left it: it waits, as if the plugin were stopped there (on or back again: rearmJobs). */
const held = (owner: Owner, e: Entry) => hasLeft(e.guildId) || offIn(owner.load, e.guildId);

/** One timer, for the soonest job that could run now. */
function arm() {
  clearTimeout(timer);
  timer = undefined;
  if (!started) return;
  let soonest = Number.POSITIVE_INFINITY;
  for (const e of entries.values()) {
    if (e.state !== 'idle' || e.due >= soonest) continue;
    const owner = owners.get(e.owner);
    // A held one left in would fire the timer over and over.
    if (runnable(owner) && owner.handlers[e.name] && !held(owner, e)) soonest = e.due;
  }
  if (soonest === Number.POSITIVE_INFINITY) return;
  timer = setTimeout(tick, Math.min(Math.max(soonest - Date.now(), 0), MAX_TIMER));
  timer.unref();
}

/** A plugin was switched on in a guild, or the bot is back in one: what waited there may run. */
export const rearmJobs = () => arm();

/** Queue what's due, start what each plugin has room for. */
function tick() {
  const now = Date.now();
  const due = [...entries.values()].filter((e) => e.state === 'idle' && e.due <= now).sort((a, b) => a.due - b.due);
  const touched = new Set<Owner>();
  for (const e of due) {
    const owner = owners.get(e.owner);
    if (!runnable(owner) || !owner.handlers[e.name] || held(owner, e)) continue;
    e.state = 'queued';
    e.queuedAt = now;
    owner.queue.push(e);
    touched.add(owner);
  }
  for (const owner of touched) pump(owner);
  arm();
}

function pump(owner: Owner) {
  if (!runnable(owner)) return;
  const oldest = owner.queue[0];
  if (owner.queue.length > BACKLOG.count || (oldest && Date.now() - (oldest.queuedAt ?? Date.now()) > BACKLOG.ms))
    once(owner, 'backlog', () => owner.log.warn(`${owner.queue.length} jobs are waiting to run (${RUN_LIMIT} at a time)`));
  while (owner.running.size < RUN_LIMIT && owner.queue.length) void start(owner, owner.queue.shift()!);
}

function flushSkips(owner: Owner) {
  if (!owner.skipBatch) return;
  owner.log.notice(`Skipped ${plural(owner.skipBatch, 'job')}: too late (maxLate)`);
  owner.skipBatch = 0;
}

async function start(owner: Owner, e: Entry) {
  const handler = owner.handlers[e.name];
  if (!runnable(owner) || !handler || entries.get(e.rowKey) !== e || held(owner, e)) {
    if (entries.get(e.rowKey) === e) e.state = 'idle';
    return;
  }
  const now = Date.now();
  const late = Math.max(0, now - e.due);
  // Too late: skipped, counted, told once per catch-up. A timer rarely fires in its exact millisecond, so
  // lateness under LATE_GRACE doesn't count (time waiting in the plugin's queue does, past that).
  if (e.options.maxLate !== null && late > e.options.maxLate + LATE_GRACE) {
    e.state = 'idle';
    statsOf(owner.id).skipped++;
    owner.log.info(`Skipped job ${e.key} (${e.name}): ${Math.round(late / 1000)}s late, over its maxLate`);
    owner.skipBatch++;
    clearTimeout(owner.skipTimer);
    owner.skipTimer = setTimeout(() => flushSkips(owner), 2_000);
    owner.skipTimer.unref();
    if (await advance(e, now)) await save(e).catch((error) => owner.log.warn(`Couldn't update job ${e.key}`, { error: String(error) }));
    return void pumpAndArm(owner);
  }

  e.state = 'running';
  e.runningSince = now;
  owner.running.add(e);
  e.attempts++;
  try {
    await save(e, now); // claimed: a crash from here on counts as an interruption
  } catch (error) {
    owner.log.warn(`Couldn't claim job ${e.key}; not running it now`, { error: String(error) });
    e.attempts--;
    e.state = 'idle';
    owner.running.delete(e);
    return void pumpAndArm(owner);
  }
  // A stop may have begun during the write (or its guild switched the plugin off): leave the job due, unclaimed.
  if (!runnable(owner) || entries.get(e.rowKey) !== e || held(owner, e)) {
    owner.running.delete(e);
    if (entries.get(e.rowKey) !== e) {
      await removeIfGone(e);
      return void pumpAndArm(owner);
    }
    e.attempts--;
    e.state = 'idle';
    e.runningSince = undefined;
    await save(e).catch((error) => owner.log.warn(`Couldn't update job ${e.key}`, { error: String(error) }));
    return void pumpAndArm(owner);
  }

  const signal = runSignal(owner.load.signal);
  const long = setTimeout(
    () => once(owner, 'long', () => owner.log.warn(`Job ${e.key} (${e.name}) has been running for over ${LONG_RUN / 60_000} minutes`)),
    LONG_RUN,
  );
  long.unref();
  const job: Job = {
    key: e.key,
    name: e.name,
    payload: e.payload,
    guildId: e.guildId || null,
    dueAt: new Date(e.due),
    late,
    signal: signal.signal,
    ...(e.repeat && 'every' in e.repeat ? { every: e.repeat.every } : {}),
    ...(e.repeat && 'cron' in e.repeat ? { cron: e.repeat.cron } : {}),
  };
  const { load } = owner;
  let failure: unknown;
  let failed = false;
  try {
    await load.run(() => runAs(load, async () => handler(job, { client: client! })));
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    signal.detach();
    clearTimeout(long);
    owner.running.delete(e);
  }
  // Ended by a stop or a shutdown (the run's signal aborted): interrupted, not finished. The bot ended it on
  // purpose, so it doesn't count toward giving up.
  const interrupted = signal.signal.aborted;
  if (interrupted) owner.log.info(`Job ${e.key} (${e.name}) was stopped before it finished (${e.options.ifInterrupted})`);
  // Not retried: a throw is the handler's own answer (unlike a crash; see ifInterrupted).
  else if (failed) owner.log.error(`Job ${e.key} (${e.name}) failed`, failure);
  // Replaced or cancelled while it ran (the handler rescheduling itself under its key): the newer one stands.
  if (entries.get(e.rowKey) === e) {
    e.attempts = interrupted ? Math.max(0, e.attempts - 1) : 0;
    e.runningSince = undefined;
    e.state = 'idle';
    if (interrupted && e.options.ifInterrupted === 'rerun')
      await save(e).catch((error) => owner.log.warn(`Couldn't update job ${e.key}`, { error: String(error) }));
    else if (await advance(e, Date.now()))
      await save(e).catch((error) => owner.log.warn(`Couldn't update job ${e.key}`, { error: String(error) }));
  } else await removeIfGone(e);
  pumpAndArm(owner);
}

/** Cancelled while it was being claimed or ran: the claim may have put its row back. (Replaced: the row is the newer one's.) */
async function removeIfGone(e: Entry) {
  if (entries.has(e.rowKey)) return;
  await remove(e.rowKey).catch((error) => log.warn(`Couldn't delete job ${e.key} of ${e.owner}`, { error: String(error) }));
}

function pumpAndArm(owner: Owner) {
  pump(owner);
  arm();
}

// --- The plugin API (bot.jobs) ---

const KEY_PATTERN = /^[^\p{Cc}]{1,100}$/u;

/** `bot.jobs` for plugin `id`. Its calls are refused once the load is closed (api.ts wraps them). */
export function jobsFor(id: string, path: string) {
  const ownerLog = createLogger(path, 'plugin');
  const warnOnce = (kind: string, text: string) => {
    const owner = owners.get(id);
    if (owner) once(owner, kind, () => owner.log.warn(text));
    else ownerLog.warn(text);
  };
  return {
    async schedule(name: string, options: JobOptions): Promise<string> {
      const handlers = owners.get(id)?.handlers ?? {};
      if (typeof handlers[name] !== 'function') throw new Error(`no job handler named "${name}" (declare it in the plugin's \`jobs\`)`);
      const o = options ?? ({} as JobOptions);
      const when = (['at', 'in', 'every', 'cron'] as const).filter((k) => o[k] !== undefined);
      if (when.length !== 1) throw new Error('give exactly one of `at`, `in`, `every` or `cron`');
      if (!(o.maxLate === Number.POSITIVE_INFINITY || (typeof o.maxLate === 'number' && o.maxLate >= 0)))
        throw new Error('`maxLate` is required: ms a run may start late (0: never late, Infinity: however late)');
      if (o.ifInterrupted !== 'rerun' && o.ifInterrupted !== 'skip') throw new Error("`ifInterrupted` is required: 'rerun' or 'skip'");
      const key = o.key ?? `job:${randomBytes(6).toString('hex')}`;
      if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw new Error('`key` is 1 to 100 characters, no control characters');
      let timezone: string | undefined;
      if (o.timezone !== undefined) {
        const zone = timeZoneName(o.timezone);
        if (!zone) throw new Error(`"${o.timezone}" isn't a time zone`);
        timezone = zone;
      }
      if (o.guildId !== undefined && o.guildId !== null && !isId(o.guildId)) throw new Error('`guildId` must be an ID');
      if (o.userId !== undefined && o.userId !== null && !isId(o.userId)) throw new Error('`userId` must be an ID');
      const serialized = JSON.stringify(o.payload ?? null);
      if (serialized === undefined) throw new Error('`payload` must be JSON');
      if (Buffer.byteLength(serialized) > MAX_PAYLOAD) throw new Error(`\`payload\` is over ${MAX_PAYLOAD / 1024} KB`);

      const now = Date.now();
      const stored: Stored = {
        maxLate: o.maxLate === Number.POSITIVE_INFINITY ? null : o.maxLate,
        ifInterrupted: o.ifInterrupted,
        ...(timezone ? { timezone } : {}),
      };
      const guildId = o.guildId ?? '';
      let repeat: Repeat = null;
      let due: number;
      if (o.every !== undefined) {
        if (!(typeof o.every === 'number' && Number.isFinite(o.every) && o.every >= MIN_EVERY))
          throw new Error(`\`every\` is at least ${MIN_EVERY / 1000} seconds (in ms)`);
        repeat = { every: Math.round(o.every) };
        due = now + repeat.every;
      } else if (o.cron !== undefined) {
        let next: Date | null;
        try {
          next = cronOf(o.cron, stored.timezone ?? coreSettings.timezone(guildId || null)).nextRun(new Date(now));
        } catch (error) {
          throw new Error(`\`cron\` isn't a valid five-field expression: ${(error as Error).message}`);
        }
        if (!next) throw new Error('`cron` never runs');
        repeat = { cron: o.cron };
        due = next.getTime();
      } else {
        const target = o.at !== undefined ? (o.at instanceof Date ? o.at.getTime() : o.at) : now + (o.in as number);
        if (typeof target !== 'number' || !Number.isFinite(target)) throw new Error('`at` / `in` must be a time (a Date or ms)');
        due = target;
        if (due < now + MIN_DELAY) {
          // Raised, not refused: a past `at` runs now-ish; a self-rescheduling loop gets 5 s per round.
          if (due > now || o.in !== undefined)
            warnOnce(
              'floor',
              `Scheduled a job sooner than ${MIN_DELAY / 1000} s; raised to ${MIN_DELAY / 1000} s (a self-rescheduling loop?)`,
            );
          due = now + MIN_DELAY;
        }
      }

      const rowKey = rowKeyOf(id, key);
      if (!entries.has(rowKey) && [...entries.values()].filter((e) => e.owner === id).length >= MAX_JOBS) {
        warnOnce('cap', `Has ${MAX_JOBS.toLocaleString('en-US')} jobs; new ones are refused (a loop creating jobs?)`);
        throw new Error(`this plugin has ${MAX_JOBS} jobs, the most it may have`);
      }
      const e: Entry = {
        rowKey,
        owner: id,
        key,
        name,
        guildId,
        userId: o.userId ?? '',
        due,
        repeat,
        options: stored,
        payload: o.payload ?? null,
        attempts: 0,
        state: 'idle',
      };
      await save(e);
      // A queued one it replaces is dropped from the queue; a running one finishes and leaves this one alone.
      const old = entries.get(rowKey);
      const owner = owners.get(id);
      if (old?.state === 'queued' && owner) owner.queue = owner.queue.filter((q) => q !== old);
      entries.set(rowKey, e);
      arm();
      return key;
    },
    async cancel(key: string): Promise<boolean> {
      const rowKey = rowKeyOf(id, key);
      const old = entries.get(rowKey);
      if (!old) return false;
      entries.delete(rowKey);
      const owner = owners.get(id);
      if (old.state === 'queued' && owner) owner.queue = owner.queue.filter((q) => q !== old);
      await remove(rowKey);
      arm();
      return true;
    },
    async get(key: string): Promise<JobInfo | null> {
      const e = entries.get(rowKeyOf(id, key));
      return e ? infoOf(e) : null;
    },
    async list(prefix = ''): Promise<JobInfo[]> {
      return [...entries.values()]
        .filter((e) => e.owner === id && e.key.startsWith(prefix))
        .sort((a, b) => a.due - b.due)
        .map(infoOf);
    },
  };
}

function infoOf(e: Entry): JobInfo {
  return {
    key: e.key,
    name: e.name,
    dueAt: new Date(e.due),
    payload: e.payload,
    guildId: e.guildId || null,
    userId: e.userId || null,
    maxLate: e.options.maxLate ?? Number.POSITIVE_INFINITY,
    ifInterrupted: e.options.ifInterrupted,
    gaveUp: e.state === 'gaveUp',
    ...(e.options.timezone ? { timezone: e.options.timezone } : {}),
    ...(e.repeat && 'every' in e.repeat ? { every: e.repeat.every } : {}),
    ...(e.repeat && 'cron' in e.repeat ? { cron: e.repeat.cron } : {}),
  };
}

// --- Deleting data (data.ts) ---

/**
 * Take every matching job out of memory, at once: none starts from here on. The caller deletes their rows, or calls
 * `restore` if that fails. `running`: some were; they finish, and aren't scheduled again.
 */
export function dropJobs(match: (job: { owner: string; userId: string; guildId: string }) => boolean) {
  const dropped = [...entries.values()].filter(match);
  for (const e of dropped) {
    entries.delete(e.rowKey);
    const owner = owners.get(e.owner);
    if (e.state !== 'queued') continue;
    e.state = 'idle';
    if (owner) owner.queue = owner.queue.filter((q) => q !== e);
  }
  arm();
  return {
    running: dropped.some((e) => e.state === 'running'),
    async restore() {
      for (const e of dropped) {
        if (entries.has(e.rowKey)) continue; // scheduled anew meanwhile
        entries.set(e.rowKey, e);
        if (e.state !== 'running' || owners.get(e.owner)?.running.has(e)) continue;
        // It finished meanwhile, and its row went with it.
        e.state = 'idle';
        e.attempts = 0;
        e.runningSince = undefined;
        if (await advance(e, Date.now()))
          await save(e).catch((error) => log.warn(`Couldn't update job ${e.key} of ${e.owner}`, { error: String(error) }));
      }
      arm();
    },
  };
}

// --- !admin jobs ---

/** Per plugin id (loaded or not): stored, waiting, running, skipped, given up and broken, without a handler, the next one. */
export function jobsSummary() {
  const byOwner = new Map<string, Entry[]>();
  for (const e of entries.values()) byOwner.set(e.owner, [...(byOwner.get(e.owner) ?? []), e]);
  for (const id of stats.keys()) if (!byOwner.has(id)) byOwner.set(id, []);
  return [...byOwner.entries()]
    .map(([id, list]) => {
      const owner = owners.get(id);
      const s = statsOf(id);
      const pending = list.filter((e) => e.state !== 'gaveUp' && e.state !== 'broken').sort((a, b) => a.due - b.due);
      return {
        id,
        loaded: !!owner,
        stored: list.length,
        waiting: owner?.queue.length ?? 0,
        running: list.filter((e) => e.state === 'running').length,
        skipped: s.skipped,
        gaveUp: list.filter((e) => e.state === 'gaveUp').length,
        broken: list.filter((e) => e.state === 'broken').length,
        noHandler: owner ? list.filter((e) => !owner.handlers[e.name]).length : 0,
        next: pending[0] ? { key: pending[0].key, at: pending[0].due } : null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** "every 1d", "every 90s". */
const everyText = (ms: number) => `every ${ms % 60_000 ? `${ms / 1000}s` : humanDuration(ms / 1000)}`;

/** One plugin's jobs, soonest first, for the admin list (never their payloads). */
export function jobsOf(id: string) {
  const owner = owners.get(id);
  return [...entries.values()]
    .filter((e) => e.owner === id)
    .sort((a, b) => a.due - b.due)
    .map((e) => ({
      key: e.key,
      name: e.name,
      due: e.due,
      repeat: e.repeat ? ('every' in e.repeat ? everyText(e.repeat.every) : `cron \`${e.repeat.cron}\` (${zoneOf(e)})`) : null,
      state: e.state,
      runningSince: e.runningSince,
      noHandler: owner ? !owner.handlers[e.name] : false,
      held: !!owner && held(owner, e),
      left: hasLeft(e.guildId),
    }));
}

/** For tests: forget everything in memory. */
export function resetJobs() {
  stopJobs();
  entries.clear();
  owners.clear();
  stats.clear();
}
