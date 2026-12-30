import { createLogger } from './logger.js';
import { createStore } from './store.js';

/*
 * Crash-loop guard. An uncaught exception still exits the bot (Node can't promise a sane state after one),
 * but first a crash record is stored, with the plugin blamed for it, if any. At the next start:
 *   - a plugin blamed for CRASH_LIMIT crashes within CRASH_WINDOW_MS is disabled (root re-enables it);
 *   - CRASH_LIMIT crashes nobody could be blamed for start the bot in safe mode, for that boot.
 * Records used for a decision are cleared, so re-enabling the plugin (or restarting after a fix) starts
 * from zero. Restarts, signals and configuration exits aren't crashes. Crashes in safe mode aren't recorded
 * either: no plugin ran, and safe mode can't help.
 *
 * An unhandled rejection doesn't exit the bot, but counts the same against the plugin blamed for it (one nobody
 * can be blamed for isn't recorded). One fault can leave many at once: they count as one per REJECTION_GAP_MS.
 */

export const CRASH_LIMIT = 3;
export const CRASH_WINDOW_MS = 10 * 60_000;
export const REJECTION_GAP_MS = 10_000;
const KEY = 'crashes';

/** A crash: when (ms), the plugin blamed (null: nobody), and how (a stack frame, or the plugin's context). */
export type Crash = {
  at: number;
  plugin: string | null;
  via?: 'stack' | 'context';
  /** An unhandled rejection: the bot went on. */
  rejection?: true;
};

const log = createLogger('core');
const store = () => createStore('core');

const read = async () => ((await store().get<Crash[]>(KEY)) ?? []).filter((c) => c && typeof c.at === 'number');

let last: Promise<unknown> = Promise.resolve();
/** One at a time: each reads the list and writes it back. Never throws. */
function add(crash: Crash): Promise<void> {
  const run = last.then(async () => {
    try {
      const recent = (await read()).filter((c) => crash.at - c.at < CRASH_WINDOW_MS);
      await store().set(KEY, [...recent, crash]);
    } catch (error) {
      log.warn("Couldn't record the crash", { error: String(error) });
    }
  });
  last = run;
  return run;
}

/** Store a crash. Never throws; the caller caps how long it waits (the database may be what broke). */
export const recordCrash = (plugin: string | null, via?: Crash['via'], now = Date.now()) =>
  add({ at: now, plugin, ...(via ? { via } : {}) });

/** When each plugin's last rejection was recorded. */
const rejected = new Map<string, number>();
/** Store an unhandled rejection of a plugin's, unless one was just now. Never throws. */
export async function recordRejection(plugin: string, via: Crash['via'], now = Date.now()) {
  if (now - (rejected.get(plugin) ?? Number.NEGATIVE_INFINITY) < REJECTION_GAP_MS) return;
  rejected.set(plugin, now);
  await add({ at: now, plugin, via, rejection: true });
}

/** What the recent crashes call for. Pure: see checkCrashes. */
export function judge(crashes: Crash[], now = Date.now()) {
  const recent = crashes.filter((c) => now - c.at < CRASH_WINDOW_MS);
  const counts = new Map<string | null, number>();
  for (const c of recent) counts.set(c.plugin, (counts.get(c.plugin) ?? 0) + 1);
  const disable = [...counts].filter(([p, n]) => p !== null && n >= CRASH_LIMIT).map(([p]) => p as string);
  const safeMode = (counts.get(null) ?? 0) >= CRASH_LIMIT;
  // Kept: recent records nothing was decided on.
  const keep = recent.filter((c) => (c.plugin === null ? !safeMode : !disable.includes(c.plugin)));
  /** The records behind each disable, for the message (how they were traced) and to put back if it fails. */
  const behind = Object.fromEntries(disable.map((p) => [p, recent.filter((c) => c.plugin === p)]));
  return { disable, safeMode, keep, behind };
}

/** At startup: decide from the stored crashes, and clear the ones acted on. */
export async function checkCrashes(now = Date.now()) {
  const crashes = await read();
  const verdict = judge(crashes, now);
  if (verdict.keep.length !== crashes.length) await store().set(KEY, verdict.keep);
  return verdict;
}

/** Put records back (a disable failed: the plugin shouldn't need three more crashes). */
export async function restoreCrashes(records: Crash[]) {
  await store().set(
    KEY,
    [...(await read()), ...records].sort((a, b) => a.at - b.at),
  );
}

/** Forget a plugin's crashes (it was disabled: re-enabling it starts from zero). */
export async function clearCrashes(plugin: string) {
  const crashes = await read();
  const keep = crashes.filter((c) => c.plugin !== plugin);
  if (keep.length !== crashes.length) await store().set(KEY, keep);
}
