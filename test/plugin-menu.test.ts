import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { Events, type MessageSendOptions } from '@fluxerjs/core';
import { textOf } from './say.js';

const dir = await mkdtemp(join(tmpdir(), 'barista-menu-'));
process.env.BARISTA_PLUGINS_DIR = dir;
process.env.BARISTA_CONFIG_DIR = join(dir, 'config');
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { disablePlugin, enablePlugin, enabledPaths, findPlugin, setProtected, stoppedPlugins } = await import('../src/repos.js');
const { plugins, resolveCommand } = await import('../src/registry.js');
const { setApplicationOwner, setRoles } = await import('../src/roles.js');
const { openMenus } = await import('../src/menu.js');
const { actionsFor } = await import('../src/plugin-menu.js');
await import('../src/commands.js');

const ROOT = '100000000000000001';
const ADMIN = '100000000000000002';
const roles = (admins: string[]) => {
  setRoles(`roles:\n  root:\n    users: ["${ROOT}"]\n  admin:\n    users: [${admins.map((a) => `"${a}"`).join(', ')}]\n`);
  setApplicationOwner(null); // forgets the cached roles (30s, for typed commands too)
};
roles([ADMIN]);

const db = openDb('sqlite::memory:');
await migrate(db);
setDb(db);
after(async () => {
  setDb(null);
  await db.destroy();
});
afterEach(() => {
  roles([ADMIN]);
  assert.equal(openMenus(), 0, 'no menu left listening');
});

async function plugin(name: string, { id = name, enable = true } = {}) {
  const at = join(dir, 'local', name);
  await mkdir(at, { recursive: true });
  await writeFile(
    join(at, 'package.json'),
    JSON.stringify({ version: '1.0.0', description: `About ${name}`, barista: { api: '0.6', fluxer: '3', id } }),
  );
  await writeFile(
    join(at, 'index.ts'),
    `export default () => ({ commands: [{ name: '${name}', description: 'x', run: async () => {} }] });\n`,
  );
  const folder = await findPlugin(`local/${name}`);
  if (enable) await enablePlugin(folder, 'root (1)');
  return folder;
}

/** Open the menu with a typed command (in a DM: no guild to look up) and drive it on a fake gateway. */
function open(user: string, typed: 'root' | 'admin', { args = [] as string[], canReact = true } = {}) {
  const client = Object.assign(new EventEmitter(), { user: { id: '1' } });
  const posted: { content: string; embeds: unknown[]; reactions: string[]; id: string }[] = [];
  const reply = async (o: MessageSendOptions) => {
    const m = {
      id: `${user}-${typed}-${posted.length}-${Math.random()}`,
      author: { id: '1' },
      client,
      content: o.content ?? '',
      embeds: (o.embeds ?? []) as unknown[],
      reactions: [] as string[],
      react: async (e: string) => {
        if (!canReact) throw new Error('refused');
        m.reactions.push(e);
      },
      removeAllReactions: async () => void (m.reactions = []),
      removeReaction: async () => {},
      edit: async (e: MessageSendOptions) => {
        if (e.content !== undefined) m.content = e.content;
        if (e.embeds) m.embeds = e.embeds as unknown[];
      },
    };
    posted.push(m);
    return m;
  };
  let usage = '';
  const { command } = resolveCommand(typed, ['plugins'])!;
  const done = Promise.resolve(
    command.run!({
      user: { id: user, username: 'someone', client },
      guildId: null,
      client,
      prefix: '!',
      options: {},
      args,
      rest: args.join(' '),
      typing: async () => {},
      reply,
      usage: async (note: string) => void (usage = note),
    } as never),
  );
  const text = () => textOf(posted.at(-1));
  const until = async (what: RegExp, last?: string) => {
    for (let i = 0; i < 400; i++) {
      if (posted.length && what.test(text()) && (!last || posted.at(-1)!.reactions.at(-1) === last)) return text();
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`never showed ${what} (${last}): ${posted.length ? `${text()} [${posted.at(-1)!.reactions}]` : 'nothing'}`);
  };
  const press = (emoji: string) =>
    client.emit(Events.MessageReactionAdd, { messageId: posted.at(-1)!.id, userId: user, emoji: { name: emoji } });
  /** Turn to the plugin called `id` on the open list, and pick it. */
  const pick = async (id: string) => {
    for (let i = 0; i < 5; i++) {
      const line = (await until(/^[^\n]*to cancel/, '❌')).split('\n').find((l) => l.includes(`\`${id}\``) && /^(\d️⃣|🔟)/.test(l));
      if (line) {
        press(/^(\d️⃣|🔟)/.exec(line)![0]);
        return until(/↩️ back/, '❌');
      }
      const before = text();
      press('➡️');
      while (text() === before) await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`${id} isn't on the list: ${text()}`);
  };
  return { posted, text, until, press, pick, done, usage: () => usage, reactions: () => posted.at(-1)!.reactions };
}
const audits = async (target: string) =>
  (await db.selectFrom('audit_log').select(['source', 'action']).where('target', '=', target).orderBy('at').execute()).map(
    (r) => `${r.source} ${r.action}`,
  );

test('what is offered, by state, role, protection and safe mode', () => {
  const p = { state: 'running', onDisk: true, broken: false, hasId: true, isProtected: false } as const;
  const root = { root: true, safe: false };
  const admin = { root: false, safe: false };
  const keys = (about: Parameters<typeof actionsFor>[0], who = root) => actionsFor(about, who).keys.join(' ');
  assert.equal(keys(p), 'stop disable protect');
  assert.equal(keys({ ...p, repo: 'r' }), 'stop disable protect update');
  assert.equal(keys({ ...p, repo: 'r' }, admin), 'stop');
  for (const state of ['stopped', 'failed', 'waiting'] as const) {
    assert.equal(keys({ ...p, state }), 'start disable protect');
    assert.equal(keys({ ...p, state }, admin), 'start');
    assert.equal(keys({ ...p, state }, { ...admin, safe: true }), '');
    assert.equal(keys({ ...p, state, isProtected: true }, admin), '');
    assert.equal(keys({ ...p, state, isProtected: true }), 'start disable unprotect');
    assert.equal(keys({ ...p, state, onDisk: false, hasId: false }), 'disable');
    assert.equal(keys({ ...p, state, onDisk: false }, admin), '');
  }
  assert.equal(keys({ ...p, state: 'waiting', waits: 'approval' }), 'approve disable protect');
  assert.equal(keys({ ...p, state: 'waiting', waits: 'approval' }, admin), '');
  assert.equal(keys({ ...p, state: 'waiting', waits: 'restart' }), 'disable protect');
  assert.equal(keys({ ...p, state: 'available' }), 'enable protect');
  assert.equal(keys({ ...p, state: 'available' }, admin), '');
  assert.equal(keys({ ...p, state: 'available', broken: true, hasId: false }), '');
  assert.match(actionsFor({ ...p, isProtected: true }, admin).why!, /Protected/);
  for (const state of ['available', 'waiting'] as const) assert.ok(actionsFor({ ...p, state, waits: 'approval' }, admin).why);
});

test('one menu for both commands: it goes by who asks; an admin’s card leaves out what only root sees', async () => {
  await plugin('viewed');
  const asRoot = open(ROOT, 'admin');
  const full = await asRoot.pick('viewed');
  assert.match(full, /Path\n`local\/viewed`/);
  assert.match(full, /▶️ start · 🚫 disable · 🔒 protect · ↩️ back · ❌ cancel/);
  asRoot.press('❌');
  await asRoot.done;
  assert.equal(asRoot.text(), 'Cancelled');
  assert.deepEqual(asRoot.reactions(), []);

  const asAdmin = open(ADMIN, 'admin');
  const card = await asAdmin.pick('viewed');
  assert.match(card, /About viewed/);
  assert.match(card, /▶️ start · ↩️ back · ❌ cancel/);
  assert.doesNotMatch(card, /Path|From|fluxer\.js|local\/viewed|disable/);
  asAdmin.press('❌');
  await asAdmin.done;
});

test('start, then stop: the typed commands, on the same message; ❌ at the prompt leaves it running', async () => {
  await plugin('worked');
  const start = open(ADMIN, 'admin');
  await start.pick('worked');
  start.press('▶️');
  await start.done;
  assert.match(start.text(), /^Started `worked`/);
  assert.equal(start.posted.length, 1);
  assert.ok(plugins.some((p) => p.path === 'local/worked'));

  const kept = open(ADMIN, 'admin');
  await kept.pick('worked');
  kept.press('⏹️');
  await kept.until(/Stop `worked`\?/, '❌');
  kept.press('❌');
  await kept.done;
  assert.match(kept.text(), /^Cancelled\nNothing changed\./);
  assert.ok(plugins.some((p) => p.path === 'local/worked'));

  const stop = open(ROOT, 'root');
  await stop.pick('worked');
  stop.press('⏹️');
  await stop.until(/Stop `worked`\?/, '❌');
  assert.deepEqual(stop.reactions(), ['✅', '❌'], 'only the prompt’s');
  stop.press('⏹️'); // a double press isn't an answer
  stop.press('✅');
  await stop.done;
  assert.match(stop.text(), /^Stopped `worked`/);
  assert.equal(stop.posted.length, 1);
  assert.ok((await stoppedPlugins()).has('local/worked'));
  assert.deepEqual(await audits('local/worked'), ['admin plugin.start', 'admin plugin.stop']);
});

test('checked again when pressed: a lost role runs nothing; new protection is the command’s to refuse', async () => {
  await plugin('guarded');
  const lost = open(ADMIN, 'admin');
  await lost.pick('guarded');
  roles([]);
  lost.press('▶️');
  await lost.done;
  assert.match(lost.text(), /^🔒 Only bot admins can use this\./);
  assert.ok(!plugins.some((p) => p.path === 'local/guarded'));
  roles([ADMIN]);

  const late = open(ADMIN, 'admin');
  await late.pick('guarded');
  await setProtected('guarded', 'root (1)');
  late.press('▶️');
  await late.done;
  assert.match(late.text(), /^Can't start `guarded`\n`guarded` is protected/);

  const seen = open(ADMIN, 'admin');
  assert.match(await seen.pick('guarded'), /Protected: only bot root can start or stop it\./);
  assert.deepEqual(seen.reactions(), ['↩️', '❌']);
  seen.press('❌');
  await seen.done;
});

test('a shared id: the picked plugin is the one acted on; gone from disk: only disable', async () => {
  await plugin('one', { id: 'same', enable: false });
  await plugin('two', { id: 'same', enable: false });
  const m = open(ROOT, 'root');
  await m.pick('local/two');
  m.press('🔌');
  await m.until(/Enable `local\/two`\?/, '❌');
  m.press('✅');
  await m.done;
  assert.match(m.text(), /^Enabled and loaded/);
  assert.deepEqual(
    [...(await enabledPaths())].filter((p) => /one|two/.test(p)),
    ['local/two'],
  );

  await plugin('gone');
  await rm(join(dir, 'local', 'gone'), { recursive: true });
  const g = open(ROOT, 'root');
  assert.match(await g.pick('local/gone'), /enabled, but not found/);
  assert.deepEqual(g.reactions(), ['🚫', '↩️', '❌']);
  g.press('🚫');
  await g.until(/Disable `local\/gone`\?/, '❌');
  g.press('✅');
  await g.done;
  assert.match(g.text(), /^Disabled `local\/gone`/);
});

test('back opens the page the plugin is on; without reactions it is the plain list', async () => {
  for (let i = 10; i < 24; i++) await plugin(`many${i}`, { enable: false });
  const m = open(ROOT, 'root');
  await m.pick('many23');
  m.press('↩️');
  assert.match(await m.until(/to cancel/, '❌'), /`many23`[\s\S]*page [2-9]\//);
  m.press('❌');
  await m.done;

  for (const [who, footer] of [
    [ROOT, /root plugins info <plugin>/],
    [ADMIN, /admin plugins start\|stop <plugin>/],
  ] as const) {
    const plain = open(who, 'admin', { canReact: false });
    await plain.done;
    assert.equal(plain.posted.length, 1);
    assert.match(plain.text(), footer);
    assert.doesNotMatch(plain.text(), /to cancel|1️⃣/);
  }
});

test('protect and unprotect, from the menu', async () => {
  await plugin('shielded');
  for (const [emoji, said, action] of [
    ['🔒', /^Protected `shielded`/, 'plugin.protect'],
    ['🔓', /^Unprotected `shielded`/, 'plugin.unprotect'],
  ] as const) {
    const m = open(ROOT, 'root');
    await m.pick('shielded');
    m.press(emoji);
    await m.done;
    assert.match(m.text(), said);
    assert.equal(m.posted.length, 1);
    assert.equal((await audits('shielded')).at(-1), `root ${action}`);
  }
});

test('changed while the list was open: the buttons go by what it is now', async () => {
  await plugin('moved');
  const m = open(ROOT, 'root');
  await m.until(/to cancel/, '❌');
  await setProtected('moved', 'root (1)');
  await disablePlugin('local/moved');
  assert.match(await m.pick('moved'), /available · 🛡️ protected/);
  assert.deepEqual(m.reactions(), ['🔌', '🔓', '↩️', '❌']);
  m.press('❌');
  await m.done;
});

test('leftover words are a typo, not the menu', async () => {
  const a = open(ADMIN, 'admin', { args: ['stpo', 'x'] });
  await a.done;
  assert.match(a.usage(), /admin plugins start\|stop <plugin>/);
  const r = open(ROOT, 'root', { args: ['stpo', 'x'] });
  await r.done;
  assert.match(r.text(), /^There's no `!root plugins stpo`\n[\s\S]*`!root plugins add/);
});

test('its own code failing between steps closes it', async () => {
  await plugin('fails');
  const m = open(ROOT, 'root');
  await m.until(/to cancel/, '❌');
  setDb(null); // the details can't be read
  try {
    m.press('1️⃣');
    await assert.rejects(m.done);
  } finally {
    setDb(db);
  }
  assert.match(m.text(), /Closed: something went wrong\./);
  assert.deepEqual(m.reactions(), []);
});
