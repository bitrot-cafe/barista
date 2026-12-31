import { EmbedBuilder, type MessageSendOptions } from '@fluxerjs/core';
import { fitLines } from './text.js';

/*
 * How the bot answers people who run it (!root, !admin, !community) and shows usage: a small embed, the outcome
 * on the first line, then why, then what to do next, each on its own line.
 */

/** The most text in a card (an embed's description holds 4096). */
export const CARD_MAX = 4000;

/** ok: done; bad: refused, failed, or done with a problem; ask: waiting for ✅ or ❌; plain: anything else. */
export type Tone = 'ok' | 'bad' | 'ask' | 'plain';
/** The color only repeats what the words say. Yellow and red are the log channel's (logger.ts). */
const COLOR: Record<Tone, number | null> = { ok: 0x22c55e, bad: 0xef4444, ask: 0xeab308, plain: null };

/** A message made of one embed. `content` is always there, and empty: an edit then clears what the message said. */
export type Card = { content: string; embeds: EmbedBuilder[] };
/** One line, or nothing. '' leaves a gap (Fluxer packs lines with none). */
export type Line = string | false | null | undefined;

/** Lines joined: nothing left out as an empty line, one gap at most between two, none at the ends. */
export const joinLines = (lines: Line[]) =>
  lines
    .filter((l) => typeof l === 'string')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Only builds it: hand it to a reply, a prompt (confirm.ts) or an edit. Text over the limit is cut at a line. */
export function card(tone: Tone, lines: Line | Line[], { title, footer }: { title?: string; footer?: string } = {}): Card {
  const embed = new EmbedBuilder().setDescription(fitLines(joinLines([lines].flat()), CARD_MAX));
  const color = COLOR[tone];
  if (color !== null) embed.setColor(color);
  if (title) embed.setTitle(title);
  if (footer?.trim()) embed.setFooter({ text: footer.trim() });
  return { content: '', embeds: [embed] };
}

/** A reason (stored lower case, without a period) as a sentence on its own line. */
export function sentence(text: string) {
  const s = text.trim();
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?…]\)?$/.test(s) ? '' : '.'}`;
}

/** A card's words, as a plain message; what was above the card (a prompt's hint) goes last. */
export function textOf({ content, embeds = [] }: MessageSendOptions, max = Number.POSITIVE_INFINITY): MessageSendOptions {
  const text = embeds.flatMap((e) => ('data' in e ? [e.data.title, e.data.description] : []));
  return { content: fitLines([...text, content].filter(Boolean).join('\n\n'), max), embeds: [] };
}

/** Send (or edit to) a card; where that fails, its text: the bot may lack Embed Links there. `max`: cut that to fit. */
export async function orText<T>(send: (content: MessageSendOptions) => Promise<T>, content: MessageSendOptions, max?: number): Promise<T> {
  try {
    return await send(content);
  } catch {
    return send(textOf(content, max));
  }
}
