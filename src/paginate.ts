import type { Card } from './card.js';
import type { Caller } from './context.js';
import { Engine } from './menu.js';

/*
 * Reaction paging for the core's embed replies, on the menu engine (menu.ts): ⬅️ / ➡️ turn the page, for
 * whoever ran the command. The embed carries its own hint (`render` is told whether reactions work).
 */

/** Split items into pages of `size` (at least one page, possibly empty). */
export function chunk<T>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += size) pages.push(items.slice(i, i + size));
  return pages.length ? pages : [[]];
}

/** Which page this is, for a footer ('' if it's the only one). `typed`: the command that shows a page, for where reactions don't work. */
export function pageHint(page: number, count: number, reactions: boolean, typed?: string) {
  if (count < 2) return '';
  const at = `page ${page + 1}/${count}`;
  return reactions ? `⬅️ previous · ➡️ next (${at})` : typed ? `${at} · ${typed}` : at;
}

/**
 * Reply with `render(page)` and let whoever ran the command page through `count` pages. `render` gets the page index
 * and whether reactions work, for its footer hint. Starts at `start` (0-based, clamped).
 */
export async function paginate(
  caller: Pick<Caller, 'client' | 'reply' | 'user'>,
  count: number,
  render: (page: number, reactions: boolean) => Card,
  { start = 0, timeoutMs = 120_000 } = {},
) {
  let reactions = count > 1;
  const menu = new Engine({
    client: caller.client,
    send: (c) => caller.reply(c),
    mayAnswer: (userId) => userId === caller.user.id,
    timeout: timeoutMs,
    botId: caller.client.user?.id,
  });
  const message = await menu.pages({ count, render: (page) => render(page, reactions) }, { start, line: () => null });
  // No Add Reactions here: say how to page instead.
  if (menu.ended === 'unusable' && message) {
    reactions = false;
    await message.edit(render(Math.min(Math.max(start, 0), count - 1), false)).catch(() => {});
  }
  return message!;
}
