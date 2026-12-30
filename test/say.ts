import assert from 'node:assert/strict';

/*
 * What a reply says, for tests: its words, one part per line (content, title, description, fields, footer), so
 * assertions read text and not JSON.
 */

type Embed = { title?: string; description?: string; fields?: { name: string; value: string }[]; footer?: { text: string } };

export function textOf(reply: unknown): string {
  if (typeof reply === 'string') return reply;
  const { content, embeds = [] } = reply as { content?: string; embeds?: { toJSON?: () => unknown }[] };
  const parts = embeds.flatMap((e) => {
    const { title, description, fields = [], footer } = (e.toJSON?.() ?? e) as Embed;
    return [title, description, ...fields.flatMap((f) => [f.name, f.value]), footer?.text];
  });
  return [content, ...parts].filter(Boolean).join('\n');
}

/** For the administration commands: every reply and edit is a card (src/card.ts), never bare text. */
export function cardText(reply: unknown): string {
  const { embeds } = (typeof reply === 'string' ? {} : reply) as { embeds?: { data: Embed }[] };
  assert.ok(embeds?.length, `not a card: ${JSON.stringify(reply)}`);
  assert.ok((embeds[0]!.data.description?.length ?? 0) <= 4096);
  return textOf(reply);
}

/** For an edit to a card: `content` must be there, or the message keeps what it said (a prompt's hint line). */
export function editText(edit: unknown): string {
  assert.equal(typeof (edit as { content?: unknown }).content, 'string', 'this edit keeps the old text');
  return cardText(edit);
}
