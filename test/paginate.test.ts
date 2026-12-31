import assert from 'node:assert/strict';
import { test } from 'node:test';
import { card } from '../src/card.js';
import { pageHint } from '../src/paginate.js';

test('pageHint: nothing for one page; how to turn it by reaction, else by command', () => {
  assert.equal(pageHint(0, 1, true), '');
  assert.equal(pageHint(1, 3, true), '⬅️ previous · ➡️ next (page 2/3)');
  assert.equal(pageHint(1, 3, false, '!admin audit <page>'), 'page 2/3 · !admin audit <page>');
  assert.equal(pageHint(1, 3, false), 'page 2/3');
});

test('a card without a page hint has no empty footer line', () => {
  const footer = (text: string) => card('plain', 'x', { footer: text }).embeds[0]!.data.footer?.text;
  assert.equal(footer(`do this\n${pageHint(0, 1, true)}`), 'do this');
  assert.equal(footer(pageHint(0, 1, true)), undefined);
});
