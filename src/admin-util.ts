import { audit } from './audit.js';
import type { Command } from './plugin.js';

/* Helpers shared by the !root and !admin command groups. */

/**
 * "name (id)": in log lines, and stored where the database says who did something. Always written with this: that's how
 * deleting a user's data (data.ts) finds them.
 */
export const who = (ctx: { user: { username: string; id: string } }) => `${ctx.user.username} (${ctx.user.id})`;

/** Record an action in the audit log, under the command group ("root" or "admin"). */
export const recorder =
  (source: string) =>
  (ctx: { user: { id: string; username: string } }, action: string, target: string, details?: Record<string, unknown>) =>
    audit(source, { action, actor: ctx.user, target, details });

/** Show the bot as typing while `work` runs: for a wait with nothing on screen yet. It lasts about 10 seconds at a time. */
export async function whileTyping<T>(ctx: { typing: () => Promise<void> }, work: () => Promise<T>): Promise<T> {
  const type = () => void ctx.typing().catch(() => {});
  type();
  const timer = setInterval(type, 8_000);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/**
 * The core's own commands of a group, needing Embed Links (their replies are cards). On each one, not on the group:
 * plugins' commands are mounted there too, and would inherit it.
 */
export const withEmbeds = (list: Command[]): Command[] =>
  list.map((c) => ({ ...c, botPermissions: [...new Set([...(c.botPermissions ?? []), 'EmbedLinks' as const])] }));

const SOURCE: Record<string, string> = {
  env: 'env',
  file: 'config file',
  guild: 'this guild',
  db: 'set here',
  default: 'default',
  missing: 'not set',
};
/** A setting's source, for display; "missing" is reserved for required settings without a value. */
export const sourceLabel = (s: { source: string; missing: boolean }) => (s.missing ? '**missing**' : SOURCE[s.source]);
