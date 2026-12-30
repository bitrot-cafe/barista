import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import { CARD_MAX, card, joinLines, orText, sentence, textOf } from '../src/card.js';
import { cardText, editText, textOf as read } from './say.js';

const { adminGroup } = await import('../src/admin.js');
const { whileTyping } = await import('../src/admin-util.js');
await import('../src/commands.js');
const { confirm } = await import('../src/confirm.js');
const { leaves, resolveCommand } = await import('../src/registry.js');
const { pluginChanges } = await import('../src/repos.js');
const { describeUpdate, rootGroup } = await import('../src/root.js');
const { API_VERSION } = await import('../src/version.js');

const data = (c: ReturnType<typeof card>) => c.embeds[0]!.data;

test('a card: lines joined with one gap at most, nothing for what is left out; its content is empty; too long is cut at a line', () => {
  assert.equal(joinLines(['a', false, undefined, null, '', '', 'b', '']), 'a\n\nb');
  const c = card('ok', ['Done', '', 'more'], { title: 'T', footer: 'F' });
  assert.equal(c.content, '');
  assert.equal(data(c).description, 'Done\n\nmore');
  assert.equal(data(c).title, 'T');
  assert.equal(data(c).footer?.text, 'F');
  assert.equal(data(card('plain', 'x')).color, undefined);
  const long = data(
    card(
      'bad',
      Array.from({ length: 500 }, (_, i) => `\`line ${i}\` text`),
    ),
  ).description!;
  assert.ok(long.length <= CARD_MAX);
  assert.match(long, /text\n…and \d+ more lines$/);
  assert.ok(data(card('bad', 'x'.repeat(9000))).description!.length <= CARD_MAX, 'one long line too');
});

test('a reason as a sentence: capital, one period', () => {
  assert.equal(sentence("it isn't enabled"), "It isn't enabled.");
  assert.equal(sentence('`x` is protected'), '`x` is protected.');
  assert.equal(sentence('done.'), 'Done.');
  assert.equal(sentence('took too long (over 30s)'), 'Took too long (over 30s).');
});

test('a card that can’t be sent goes out as text', async () => {
  const sent: unknown[] = [];
  const send = async (c: { embeds?: unknown[] }) => {
    if (c.embeds?.length) throw new Error('no Embed Links');
    sent.push(c);
  };
  await orText(send, { ...card('ask', ['Q?', 'why'], { title: 'T' }), content: 'hint' });
  assert.deepEqual(sent, [{ content: 'T\n\nQ?\nwhy\n\nhint', embeds: [] }]);
  assert.ok(textOf(card('plain', Array(100).fill('0123456789'.repeat(3))), 2000).content!.length <= 2000);
});

/** Ask with confirm(), and react with `emoji` (none: let it time out). Returns what it posted, and the answer. */
async function asked(emoji: string | null, canReact = true) {
  const client = new EventEmitter() as unknown as Client;
  const posted: unknown[] = [];
  const reply = async (content: unknown) => {
    posted.push(content);
    return {
      id: 'p',
      react: async (e: string) => {
        if (!canReact) throw new Error('no');
        if (e === '❌' && emoji)
          setImmediate(() => client.emit(Events.MessageReactionAdd, { messageId: 'p', userId: '1', emoji: { name: emoji } } as never));
      },
      edit: async (m: unknown) => void posted.push(m),
      removeAllReactions: async () => {},
    };
  };
  const result = await confirm({ client, reply, user: { id: '1' } } as never, card('ask', 'Sure?'), { timeoutMs: 40 });
  return { posted, ...result };
}

test('confirm: posts the card under its hint; without a yes, `no()` says why and clears the hint', async () => {
  const yes = await asked('✅');
  assert.equal(yes.ok, true);
  assert.match(cardText(yes.posted[0]), /^✅ to go ahead.*\nSure\?$/);
  assert.equal(editText(yes.posted.at(-1)), 'Sure?', 'answered: the question stays, without its hint');
  const no = await asked('❌');
  assert.equal(no.ok, false);
  assert.equal(editText(no.no()), 'Cancelled\nNothing changed.');
  assert.equal(editText((await asked(null)).no()), 'Timed out\nNothing changed.');
  assert.match(editText((await asked(null, false)).no('Clone removed.')), /can't add reactions here[\s\S]*\nClone removed\.$/);
});

test('every core command under !root, !admin and !community needs Embed Links; a plugin’s mounted there doesn’t', () => {
  for (const group of [rootGroup, adminGroup]) {
    const own = leaves(group).filter((c) => !c.origin);
    assert.ok(own.length > 3);
    for (const c of own) assert.ok(c.botPermissions?.includes('EmbedLinks'), c.name);
    group.subcommands!.push({ name: 'mounted', description: 'x', run: async () => {} });
    try {
      assert.deepEqual(resolveCommand(group.name, ['mounted'])!.command.botPermissions, []);
    } finally {
      group.subcommands!.pop();
    }
  }
  assert.ok(resolveCommand('community', ['rules', 'allow'])!.command.botPermissions?.includes('EmbedLinks'));
});

const at = (path: string, version: string, extra = {}) => ({
  path,
  api: API_VERSION,
  fluxer: '*',
  meta: { id: path.split('/').pop()!, version } as never,
  ...extra,
});
const update = (files: string[], before: ReturnType<typeof at>[], plugins: ReturnType<typeof at>[]) => ({
  name: 'r',
  from: 'a'.repeat(40),
  to: 'b'.repeat(40),
  count: 7,
  commits: ['1 one', '2 two', '3 three'],
  files,
  before,
  plugins,
});

test('an update: which plugins changed, and whether something they share did', () => {
  const both = [at('r/one', '1.0.0'), at('r/two', '1.0.0')];
  const changes = (files: string[], list = both) => {
    const { changed, shared } = pluginChanges(update(files, list, list));
    return [[...changed], shared];
  };
  assert.deepEqual(changes(['one/index.ts']), [['r/one'], false]);
  assert.deepEqual(changes(['one/README.md']), [['r/one'], false], 'its own files all count');
  assert.deepEqual(changes(['README.md', 'LICENSE', '.gitignore', '.github/workflows/ci.yml', 'docs/a.md']), [[], false]);
  assert.deepEqual(changes(['lib/util.ts']), [[], true]);
  assert.deepEqual(changes(['package.json']), [[], true]);
  assert.deepEqual(changes(['one-more/index.ts']), [[], true], 'a folder that only starts with the same name');
  assert.deepEqual(changes(['lib/x.ts'], [at('r', '1.0.0')]), [['r'], false], 'a repo that is one plugin');
});

test('the update preview: versions, new, removed and changed plugins by name; the rest counted; what won’t load', () => {
  const before = [at('r/bump', '1.0.0'), at('r/same', '1.0.0'), at('r/idle', '1.0.0'), at('r/idle2', '1.0.0'), at('r/gone', '1.0.0')];
  const after = [at('r/bump', '1.1.0'), at('r/same', '1.0.0'), at('r/idle', '1.0.0'), at('r/idle2', '1.0.0'), at('r/fresh', '0.1.0')];
  const files = ['bump/index.ts', 'same/index.ts', 'gone/index.ts', 'fresh/index.ts'];
  assert.equal(
    describeUpdate(update(files, before, after), 2),
    [
      '**r** `aaaaaaa` → `bbbbbbb` · 7 commits',
      '• `1 one`',
      '• `2 two`',
      '• …and 5 more',
      '',
      'Changes',
      '`bump` v1.0.0 → v1.1.0',
      '`same` v1.0.0 · changed, same version',
      '`fresh` new · v0.1.0',
      '`gone` **removed**',
      '2 more plugins unchanged',
    ].join('\n'),
  );
  assert.match(describeUpdate(update([...files, 'lib/x.ts'], before, after)), /2 more plugins: files they may share changed$/);
  // Won't load here: said, changed or not.
  const old = [at('r/idle', '1.0.0', { api: '99.0' })];
  assert.match(describeUpdate(update([], old, old)), /`idle` v1\.0\.0 · unchanged · ⛔ needs bot API 99\.0.*won't load/);
});

test('typing goes on until the work ends, also when it fails', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let typed = 0;
    const ctx = { typing: async () => void typed++ };
    let fail = (_: Error) => {};
    const work = whileTyping(ctx, () => new Promise<void>((_, reject) => (fail = reject)));
    mock.timers.tick(16_000);
    assert.equal(typed, 3);
    fail(new Error('no such repo'));
    await assert.rejects(work, /no such repo/);
    mock.timers.tick(60_000);
    assert.equal(typed, 3);
  } finally {
    mock.timers.reset();
  }
});

test('the test helper reads every part of an embed', () => {
  assert.equal(
    read({ content: 'c', embeds: [{ title: 't', fields: [{ name: 'n', value: 'v' }], footer: { text: 'f' } }] }),
    'c\nt\nn\nv\nf',
  );
});
