import type { Client, Message, MessageSendOptions } from '@fluxerjs/core';
import { type Card, card, type Line } from './card.js';
import type { Caller } from './context.js';
import { Engine } from './menu.js';
import type { MenuContent, MenuEnd } from './plugin.js';
import { hasRole } from './roles.js';

/*
 * The core's yes/no prompts, on the menu engine (menu.ts): post it (a card, card.ts), add ✅ ❌, and wait for an
 * answer from someone allowed to give it (the command's author, or any bot root). A yes leaves the question without its
 * hint. After anything else the caller must edit the prompt right away. Prompts end at shutdown.
 */

type AskOptions = {
  client: Client;
  /** Posts the prompt (a reply, a channel message, a DM) and returns it. */
  send: (content: MessageSendOptions) => Promise<Message>;
  /** Whose ✅/❌ counts. Other reactions are ignored. */
  mayAnswer: (userId: string) => boolean | Promise<boolean>;
  timeoutMs?: number;
};

/**
 * Post a prompt and wait. `answer`: true on ✅, false on ❌, null on timeout or shutdown; `by`: who
 * answered. `noReactions`: the reactions couldn't be added (no Add Reactions permission); the prompt says
 * so and nothing listens, so put another way through in it. `stopped`: the bot is shutting down.
 */
export async function ask(content: MenuContent, { client, send, mayAnswer, timeoutMs = 120_000 }: AskOptions) {
  const menu = new Engine({ client, send, mayAnswer, timeout: timeoutMs, botId: client.user?.id, quiet: true });
  const yes = await menu.confirm(content);
  if (yes) await menu.end('done'); // answered: stop listening, reactions and hint off
  const answer = yes ? true : menu.ended === 'cancelled' && menu.answeredBy ? false : null;
  return {
    answer,
    by: answer === null ? null : menu.answeredBy,
    prompt: menu.message!,
    noReactions: menu.ended === 'unusable',
    stopped: menu.ended === 'stopped',
  };
}

/** Anyone holding bot root. */
export const anyRoot = (client: Client) => (userId: string) => hasRole({ id: userId, client }, 'root');

/** Why a prompt ended without a yes. */
const NO: Partial<Record<MenuEnd, string>> = {
  timeout: 'Timed out',
  unusable: "Cancelled: I can't add reactions here, so this can't be answered",
  stopped: 'Cancelled: the bot is shutting down',
};

/**
 * Ask whoever ran the command to confirm (a reply). `ok`: true on ✅; false on ❌ or after the timeout, and then
 * `no()` is what to edit the prompt to: why it ended, and that nothing changed (or `lines`).
 */
export async function confirm(caller: Pick<Caller, 'client' | 'reply' | 'user'>, content: MenuContent, { timeoutMs = 120_000 } = {}) {
  const menu = new Engine({
    client: caller.client,
    send: (c) => caller.reply(c),
    mayAnswer: (userId) => userId === caller.user.id,
    timeout: timeoutMs,
    botId: caller.client.user?.id,
    quiet: true,
  });
  const ok = await menu.confirm(content);
  if (ok) await menu.end('done'); // answered: stop listening, reactions and hint off
  const no = (...lines: Line[]): Card =>
    card('plain', [(menu.ended && NO[menu.ended]) ?? 'Cancelled', ...(lines.length ? lines : ['Nothing changed.'])]);
  return { ok, no, prompt: menu.message! };
}
