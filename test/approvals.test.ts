import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Client } from '@fluxerjs/core';
import { cardText, editText, textOf } from './say.js';

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-approvals-'));
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { askApprovals } = await import('../src/approvals.js');
const { awaitingApproval } = await import('../src/loader.js');
const { loadSettings, setSetting } = await import('../src/settings.js');
await import('../src/core-settings.js');

const db = openDb('sqlite::memory:');
await migrate(db);
setDb(db);
await loadSettings();
after(async () => {
  setDb(null);
  await db.destroy();
});

const LOG = '100000000000000009';
await setSetting('core', 'log_channel', LOG, 't');

const info = (scripts: string[] = []) => ({
  lockHash: 'a'.repeat(64),
  total: 1,
  direct: [{ name: 'sharp', version: '1.0.0' }],
  scripts,
  allowed: scripts,
  elsewhere: [],
});

/** Ask in a log channel where the bot can embed, can't, or it isn't known (null). Reactions are refused, so it ends at once. */
async function askIn(embeds: boolean | null, scripts?: string[]) {
  const folder = { path: 'local/waits', id: 'waits', dir: '/nowhere', source: 'local' };
  awaitingApproval.set(folder.path, { folder, info: info(scripts) } as never);
  const client = new EventEmitter() as unknown as Client;
  const posted: unknown[] = [];
  const edits: unknown[] = [];
  let reacted = false;
  const channel = { id: LOG, guildId: '1' };
  const guild = {
    channels: new Map(embeds === null ? [] : [[LOG, channel]]),
    members: { me: { permissionsIn: () => ({ has: () => embeds }) } },
  };
  Object.assign(client, {
    guilds: new Map([['1', guild]]),
    channels: {
      get: () => channel,
      send: async (_: string, content: unknown) => {
        posted.push(content);
        return {
          id: 'p',
          react: async () => {
            reacted = true;
            throw new Error('no reactions here'); // ends it at once: the engine edits it itself
          },
          edit: async (m: unknown) => void edits.push(m),
          removeAllReactions: async () => {},
        };
      },
    },
  });
  await askApprovals(client);
  awaitingApproval.clear();
  return { posted, edits, reacted };
}

test('the approval prompt: a card where the bot can embed, else all of it as text, its edits too', async () => {
  const yes = await askIn(true);
  assert.match(cardText(yes.posted[0]), /Approve the dependencies of `[^`]*waits`\?[\s\S]*sharp@1\.0\.0/);
  assert.match(editText(yes.edits.at(-1)), /can't add reactions here/);
  for (const embeds of [false, null]) {
    const no = await askIn(embeds, ['sharp']);
    for (const m of [no.posted[0], no.edits.at(-1)] as { content: string; embeds: unknown[] }[]) {
      assert.deepEqual(m.embeds, []);
      assert.match(m.content, /^Approve the dependencies of [\s\S]*will run\*\*: `sharp`/);
    }
    assert.match((no.posted[0] as { content: string }).content, /✅ to go ahead[^\n]*$/, 'the hint after the question');
  }
});

test('too much to show: said, with no ✅ under a cut list', async () => {
  const many = Array.from({ length: 60 }, (_, i) => `${'s'.repeat(100)}${i}`);
  for (const embeds of [true, false]) {
    const { posted, reacted } = await askIn(embeds, many);
    assert.equal(posted.length, 1);
    assert.match(textOf(posted[0]), /too much to show here\.\nUse `!root plugins approve/);
    assert.equal(reacted, false);
  }
});
