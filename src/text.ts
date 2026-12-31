/*
 * Echoing text the bot didn't write: what a user typed, and what a plugin repo supplies (commit subjects,
 * versions). It comes back inside a code span, so it shows as written and can't change the formatting of
 * the rest of the message.
 */

/** `text` cut to `max` characters, ending in "…" when it was longer. */
export const clip = (text: string, max: number) => (text.length > max ? `${cutAt(text, max - 1)}…` : text);

/** The first `n` UTF-16 units of `text`, one fewer if that would split an emoji (a surrogate pair) in half. */
const cutAt = (text: string, n: number) => {
  const last = text.charCodeAt(n - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
};

/** "1 job", "2 jobs", "0 entries". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The longest message content the bot sends (Fluxer's default limit; instances may allow more). */
export const MESSAGE_MAX = 2000;

/**
 * `cuttable` + `kept`, within `max` characters: `cuttable` is cut (marked) to make room, `kept` only if it
 * can't fit on its own. For prompts whose question and what's approved must stay whole.
 */
export function fitMessage(cuttable: string, kept: string, max: number) {
  if (cuttable.length + kept.length <= max) return cuttable + kept;
  const mark = '\n…(cut to fit)';
  const room = max - kept.length - mark.length;
  if (room <= 0) return clip(kept, max);
  // At a line break: a cut mid-line could leave a code span open, which would swallow the kept part.
  const head = cutAt(cuttable, room);
  const line = head.lastIndexOf('\n');
  return `${line > 0 ? head.slice(0, line) : head}${mark}${kept}`;
}

/** `text` cut at a line break to fit `max`, saying how many lines were left out. */
export function fitLines(text: string, max: number) {
  if (text.length <= max) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let length = 0;
  for (const l of lines) {
    if (length + l.length + 1 > max - 40) break;
    kept.push(l);
    length += l.length + 1;
  }
  if (!kept.length) return clip(text, max); // one long line
  return `${kept.join('\n')}\n…and ${lines.length - kept.length} more lines`;
}

/** `text` on one line: line breaks and other control characters become a space. */
export const oneLine = (text: string) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');

/**
 * Text shown inside an inline code span, on one line and at most `max` characters. A backtick would end
 * the span early, so it's swapped for a look-alike; a line break would let the text pose as lines of the
 * message around it (a fake "✅" in a prompt), so it's flattened.
 */
export const code = (text: string, max = 200) => `\`${clip(oneLine(text), max).replace(/`/g, 'ˋ')}\``;

/**
 * Text shown as prose (not in a code span), e.g. a plugin's setting description: markdown that could add
 * emphasis, spoilers or masked links is escaped, so it shows as written. One line, at most `max` characters.
 */
export const plain = (text: string, max = 300) => clip(oneLine(text), max).replace(/[\\*_~|[\]`]/g, '\\$&');
