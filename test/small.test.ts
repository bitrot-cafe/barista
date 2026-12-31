import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Client, Events, type Message } from '@fluxerjs/core';
import { textOf } from './say.js';

/* The smaller modules: context, paginate, status, plugin-list, plugin-info. */

const dir = await mkdtemp(join(tmpdir(), 'barista-small-'));
process.env.BARISTA_PLUGINS_DIR = dir;
process.env.BARISTA_CONFIG_DIR = join(dir, 'config');
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { callerFrom } = await import('../src/context.js');
const { card } = await import('../src/card.js');
const { chunk, paginate } = await import('../src/paginate.js');
const { setStatusTemplate, startStatus } = await import('../src/status.js');
const { setDebug } = await import('../src/logger.js');
const { entriesOf, labels, listTitle, sections, stateOf } = await import('../src/plugin-list.js');
const { infoEmbed } = await import('../src/plugin-info.js');
const { disabledPlugins } = await import('../src/registry.js');
const { enabledPlugins, findPluginFolders, setProtected, setStopped } = await import('../src/repos.js');

const db = openDb('sqlite::memory:');
await migrate(db);
setDb(db);
after(async () => {
  setDb(null);
  await db.destroy();
});

test('context: from the message; the guild and member are looked up once; none in a DM', async () => {
  let guilds = 0;
  let members = 0;
  const message = (guildId: string | null) =>
    ({
      author: { id: '1' },
      guildId,
      channelId: '2',
      attachments: new Map([['a', { id: 'a' }]]),
      resolveGuild: async () => {
        guilds++;
        return { members: { resolve: async (id: string) => ({ id, n: ++members }) } };
      },
    }) as unknown as Message;
  const here = callerFrom(message('3'));
  assert.deepEqual([here.guildId, here.isDM, here.channelId, here.attachments.length], ['3', false, '2', 1]);
  assert.equal(await here.member(), await here.member());
  await here.guild();
  assert.deepEqual([guilds, members], [1, 1]);
  const dm = callerFrom(message(null));
  assert.deepEqual([dm.isDM, await dm.guild(), await dm.member(), guilds], [true, null, null, 1]);
});

test('paginate: pages of a size, at least one; one page needs no reactions; without them it says how to page', async () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 2), [[]]);
  const show = async (count: number, start = 0) => {
    const said: string[] = [];
    const reactions: string[] = [];
    const reply = async (r: unknown) => {
      said.push(textOf(r));
      return {
        id: 'm',
        react: async (e: string) => {
          reactions.push(e);
          throw new Error('Missing Permissions');
        },
        edit: async (e: unknown) => void said.push(textOf(e)),
        removeAllReactions: async () => {},
      };
    };
    const client = Object.assign(new EventEmitter(), { user: { id: '9' } });
    await paginate({ client, reply, user: { id: '1' } } as never, count, (p, r) => card('plain', '', { title: `page ${p} ${r}` }), {
      start,
    });
    return { said, reactions: reactions.length };
  };
  assert.deepEqual(await show(1), { said: ['page 0 false'], reactions: 0 });
  assert.equal((await show(3, 9)).said.at(-1), 'page 2 false', 'past the end: the last page');
});

test('status: its placeholders; stored and back to the default; debug mode shows; bursts are sent once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => setDebug(null));
  const sent: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    guilds: new Map([['1', {}]]),
    user: { setPresence: (p: { customStatus: { text: string } }) => void sent.push(p.customStatus.text) },
  }) as unknown as Client;
  startStatus(client);
  assert.equal(await setStatusTemplate(client, '{prefix}x {guilds}/{guilds}', 't'), '!x 1/1');
  client.guilds.set('2', {} as never);
  for (let i = 0; i < 3; i++) client.emit(Events.GuildCreate, {} as never);
  t.mock.timers.tick(2_000);
  assert.deepEqual(sent, ['!x 2/2']);
  assert.match(await setStatusTemplate(client, null, 't'), /^!help/);
  setDebug(true);
  assert.match(await setStatusTemplate(client, 'x', 't'), /^DEBUG: commit /);
});

test('the plugin list and one plugin’s details: state, names, versions; an admin sees less than root', async () => {
  const add = async (name: string, barista: object, pkg: object = {}) => {
    await mkdir(join(dir, 'local', name), { recursive: true });
    await writeFile(
      join(dir, 'local', name, 'package.json'),
      JSON.stringify({ version: '1.2.3', barista: { api: '0.1', fluxer: '3', ...barista }, ...pkg }),
    );
    await writeFile(join(dir, 'local', name, 'index.ts'), 'export default () => ({ commands: [] });\n');
  };
  await add(
    'one',
    { id: 'one', title: 'First', config: { key: { type: 'string', description: 'x' } } },
    { description: 'About one', dependencies: { tiny: '^1' } },
  );
  await add('two', { id: 'same' });
  await add('three', { id: 'same', title: 'Three' });
  await add('bad', { id: 'NOT VALID' });
  for (const p of ['local/one', 'local/two', 'local/three', 'local/lost'])
    await db.insertInto('plugins_enabled').values({ path: p, enabled_at: '2026-01-01T00:00:00Z', enabled_by: 'root (1)' }).execute();
  await setStopped('local/two', 'al`ice (123)');
  await setProtected('one', 'root (1)');
  disabledPlugins.push({ path: 'local/three', reason: 'no `key`', kind: 'setting' });
  const folders = (await findPluginFolders()).filter((f) => f.source === 'local');
  const enabled = await enabledPlugins();
  const state = (path: string, onDisk = true) => stateOf(path, enabled, onDisk).state;
  assert.deepEqual(
    ['one', 'two', 'three', 'bad'].map((p) => state(`local/${p}`)),
    ['waiting', 'stopped', 'waiting', 'available'],
  );
  assert.equal(state('local/lost', false), 'failed');
  assert.doesNotMatch(stateOf('local/two', enabled, true).note, /123|al`ice/);
  assert.deepEqual(['local/one', 'local/two', 'local/lost'].map(labels(folders)), ['one', 'local/two', 'local/lost']);

  const full = entriesOf(folders, enabled, new Set(['one']), { full: true });
  assert.deepEqual(
    full.map((e) => e.state),
    ['waiting', 'waiting', 'failed', 'stopped', 'available'],
  );
  assert.equal(listTitle(full), 'Plugins: 0 running · 2 waiting · 1 failed · 1 stopped');
  assert.match(full.find((e) => e.path === 'local/one')!.text, /🛡️ \*\*First\*\* · `one` · v1\.2\.3 · loads at the next restart/);
  assert.match(full.find((e) => e.path === 'local/bad')!.text, /⚠️ /);
  assert.doesNotMatch(
    entriesOf(folders, enabled, new Set())
      .map((e) => e.text)
      .join('\n'),
    /v1\.2\.3|⚠️/,
  );
  assert.ok(sections(full.slice(0, 1), full).includes('**Waiting** (2)'));

  const one = folders.find((f) => f.path === 'local/one')!;
  const info = async (isFull: boolean) => textOf({ embeds: [await infoEmbed(one, { full: isFull, prefix: '!' })] });
  const [root, admin] = [await info(true), await info(false)];
  assert.match(root, /^First\nAbout one\nPath\n`local\/one`/);
  assert.match(root, /Dependencies\n⛔ it has dependencies but no package-lock\.json/);
  assert.match(root, /⚠️ Plugin: \*\*0\.1\*\*/);
  assert.match(admin, /State\n⏳ waiting · loads at the next restart · 🛡️ protected/);
  assert.match(admin, /Settings\n`key`\n\(set once it's loaded\)/);
  assert.doesNotMatch(admin, /local\/one|Dependencies|fluxer\.js/);
});
