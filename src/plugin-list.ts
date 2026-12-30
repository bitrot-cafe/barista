import { safeMode, safeModeReason } from './config.js';
import { disabledPlugins, plugins } from './registry.js';
import type { PluginFolder, Stopped } from './repos.js';
import { clip, plain } from './text.js';

/*
 * The plugins as `!admin plugins` and `!root plugins` show them: one state each, one line each, named by the id
 * people type.
 */

/** The states, in the order they're listed. 🛡️ marks protection, which isn't a state. */
export const STATES = [
  { key: 'running', emoji: '🟢', title: 'Running' },
  // Enabled and healthy, but it needs a person, another plugin, or a restart.
  { key: 'waiting', emoji: '⏳', title: 'Waiting' },
  // Enabled, but refused (clash, incompatible, broken) or missing.
  { key: 'failed', emoji: '🔴', title: 'Failed' },
  // Enabled, and stopped by an admin.
  { key: 'stopped', emoji: '⚫', title: 'Stopped' },
  { key: 'available', emoji: '⚪', title: 'Available' },
] as const;
export type StateKey = (typeof STATES)[number]['key'];
export const emojiOf = (state: StateKey) => STATES.find((s) => s.key === state)!.emoji;

/** "alice (123…)" → "alice", for display. */
const nameOf = (by: string | null) => (by ? by.replace(/ \(\d+\)$/, '') : 'the bot');
const when = (at: string) => `<t:${Math.floor(Date.parse(at) / 1000)}:R>`;

/** What to call a plugin: its id, or its path if the id is shared or can't be read. Either works as typed. */
export function labels(folders: PluginFolder[]) {
  return (path: string) => {
    const id = folders.find((f) => f.path === path)?.id ?? plugins.find((p) => p.path === path)?.meta.id;
    if (!id) return path;
    return folders.some((f) => f.path !== path && (f.id === id || f.path.split('/').pop() === id)) ? path : id;
  };
}

/** One plugin's state, and what to say about it: why it isn't running, or who stopped it. */
export function stateOf(path: string, enabled: Map<string, Stopped | null>, onDisk: boolean): { state: StateKey; note: string } {
  if (plugins.some((p) => p.path === path)) return { state: 'running', note: '' };
  if (!enabled.has(path)) return { state: 'available', note: '' };
  const mark = enabled.get(path);
  if (mark) return { state: 'stopped', note: `by ${plain(nameOf(mark.by), 100)}, ${when(mark.at)}` };
  const why = disabledPlugins.find((d) => d.path === path && d.kind !== 'stopped');
  if (why) return { state: why.kind === 'failed' ? 'failed' : 'waiting', note: why.reason };
  if (!onDisk) return { state: 'failed', note: 'enabled, but not found' };
  return { state: 'waiting', note: safeMode ? 'safe mode is on: nothing loads' : 'loads at the next restart' };
}

/** `text` cut to `max`, without leaving a code span open. */
const short = (text: string, max = 200) => {
  const cut = clip(text, max);
  return cut !== text && (cut.match(/`/g)?.length ?? 0) % 2 ? `${cut}\`` : cut;
};

export type Entry = { path: string; state: StateKey; text: string };

/** Every plugin, by state and then name. `full`: with versions and what's wrong on disk (root's list). */
export function entriesOf(
  folders: PluginFolder[],
  enabled: Map<string, Stopped | null>,
  isProtected: Set<string>,
  { full = false } = {},
): Entry[] {
  const label = labels(folders);
  const paths = [...new Set([...folders.map((f) => f.path), ...enabled.keys()])];
  const entries = paths.map((path) => {
    const f = folders.find((x) => x.path === path);
    const { state, note } = stateOf(path, enabled, !!f);
    const id = label(path);
    const shield = f?.id && isProtected.has(f.id) ? '🛡️ ' : '';
    const declares = f?.meta?.declaredId ? ` (declares \`${f.meta.declaredId}\`)` : '';
    // The version that's running; the folder may have changed (or broken) since.
    const version = plugins.find((p) => p.path === path)?.meta.version ?? f?.meta?.version;
    const broken = full && f?.problem && (state === 'running' || state === 'available') ? f.problem : '';
    const text = [
      `${emojiOf(state)} ${shield}${f?.title && f.title !== id ? `**${plain(f.title, 100)}** · \`${id}\`` : `**\`${id}\`**`}${declares}`,
      full && version ? `v${version}` : '',
      short(note),
      broken ? `${state === 'running' ? '⚠️ on disk now: ' : '⚠️ '}${short(broken)}` : '',
    ];
    return { path, state, name: id, text: text.filter(Boolean).join(' · ') };
  });
  const order = (e: Entry) => STATES.findIndex((s) => s.key === e.state);
  return entries.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
}

/** "Plugins: 3 running · 1 failed" (what's only available isn't counted). */
export function listTitle(entries: Entry[]) {
  const counts = STATES.filter((s) => s.key !== 'available').flatMap(({ key }) => {
    const n = entries.filter((e) => e.state === key).length;
    return n || key === 'running' ? [`${n} ${key}`] : [];
  });
  return `Plugins: ${counts.join(' · ')}`;
}

/** The entries of a page under their states' headings (repeated on each page), counted over `all`. `line`: how to show one. */
export const sections = (page: Entry[], all: Entry[], line: (e: Entry) => string = (e) => e.text): string[] =>
  STATES.flatMap((s) => {
    const lines = page.filter((e) => e.state === s.key).map(line);
    return lines.length ? ['', `**${s.title}** (${all.filter((e) => e.state === s.key).length})`, ...lines] : [];
  });

/** What safe mode means for the list, if it's on. */
export const safeModeLine = () =>
  safeMode &&
  `**Safe mode** (${safeModeReason}): nothing loads until ${safeModeReason === 'BARISTA_SAFE_MODE=true' ? 'the bot restarts without it' : 'the next restart'}.`;
