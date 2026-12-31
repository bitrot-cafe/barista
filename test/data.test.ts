import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import { sql } from 'kysely';
import { cardText, editText } from './say.js';

const dir = await mkdtemp(join(tmpdir(), 'barista-data-'));
process.env.BARISTA_PLUGINS_DIR = dir;
process.env.BARISTA_CONFIG_DIR = join(dir, 'config');
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { migrations } = await import('../src/db/migrations/index.js');
const { BY_COLUMNS, DATA_TABLES } = await import('../src/db/schema.js');
const { deleteGuildData, deletePluginData, deleteUserData, guildData, userData } = await import('../src/data.js');
const { dataGroup } = await import('../src/data-command.js');
const { resetCooldowns, takeCooldown } = await import('../src/cooldown.js');
const { audit, recentAudit } = await import('../src/audit.js');
const { createStore } = await import('../src/store.js');
const { loadRules, rulesIn, setRule, switchedOff, switchPlugin } = await import('../src/rules.js');
const { hasLeft, loadGuilds, syncGuilds } = await import('../src/guilds.js');
const { approve } = await import('../src/deps.js');
const { loadSettings, storedValue } = await import('../src/settings.js');
const { enablePlugin, findPlugin, setProtected, setStopped, stopAgain, stoppedPlugins } = await import('../src/repos.js');
const { setRoles } = await import('../src/roles.js');
await import('../src/core-settings.js');

const db = openDb(process.env.TEST_DATABASE_URL ?? 'sqlite::memory:');
await migrate(db);
setDb(db);
after(async () => {
  for (const t of DATA_TABLES) await db.deleteFrom(t).execute();
  setDb(null);
  await db.destroy();
});
beforeEach(async () => {
  for (const t of DATA_TABLES) await db.deleteFrom(t).execute();
  await loadRules();
  await loadSettings();
});

const ROOT = '100000000000000001';
const ALICE = '100000000000000002';
const BOB = '100000000000000003';
const GUILD = '200000000000000001';
const by = (id: string) => `Al (the 1st) (${id})`;
const at = '2026-01-01T00:00:00.000Z';
setRoles(`roles:\n  admin:\n    users: ["${ALICE}"]\n`);

/** Every row of every table, as text. */
async function dump() {
  const all: Record<string, string[]> = {};
  for (const t of DATA_TABLES) all[t] = (await db.selectFrom(t).selectAll().execute()).map((r) => JSON.stringify(r));
  return all;
}
const naming = async (id: string) =>
  Object.entries(await dump()).flatMap(([t, rows]) => rows.filter((r) => r.includes(id)).map((r) => `${t}: ${r}`));

/** One of everything about a user. */
async function fill(id: string, tag: string) {
  const s = createStore('games');
  await s.user(id).set('xp', 1);
  await s.guild(GUILD).user(id).set('xp', 2);
  await setRule(
    GUILD,
    { target: { type: 'command', name: `x${tag}` }, principal: { type: 'user', id }, effect: 'deny', grants: [] },
    by(id),
  );
  await setRule(
    GUILD,
    { target: { type: 'command', name: `x${tag}` }, principal: { type: 'everyone', id: '' }, effect: 'allow', grants: [] },
    by(id),
  );
  await switchPlugin(GUILD, `off${tag}`, false, by(id));
  await setProtected(`prot${tag}`, by(id));
  await db
    .insertInto('settings')
    .values({ guild_id: '', scope: 'core', key: `k${tag}`, value: '1', updated_at: at, updated_by: by(id) })
    .execute();
  await db
    .insertInto('plugin_repos')
    .values({ name: `r${tag}`, url: 'u', ref: '', commit: 'c', updated_at: at, updated_by: by(id) })
    .execute();
  await db
    .insertInto('plugins_enabled')
    .values({ path: `local/p${tag}`, enabled_at: at, enabled_by: by(id), stopped_at: at, stopped_by: by(id) })
    .execute();
  await db
    .insertInto('plugin_approvals')
    .values({ path: `local/p${tag}`, lock_hash: 'h', approved_at: at, approved_by: by(id) })
    .execute();
  await db
    .insertInto('plugin_ids')
    .values({ path: `local/p${tag}`, id: `id${tag}`, set_at: at, set_by: by(id) })
    .execute();
  for (const [key, kind] of [
    [`job:games:${tag}`, 'job'],
    [`cooldown:u:${id}:daily`, 'cooldown'],
  ] as const)
    await db
      .insertInto('timers')
      .values({ key, kind, owner: 'games', guild_id: '', user_id: id, due_at: at, payload: JSON.stringify({ id }) })
      .execute();
  await audit('root', { action: 'plugin.enable', actor: { id, username: 'Al' }, target: 'x' });
  await audit('mod', { action: 'ban', actor: { id: ROOT, username: 'root' }, target: id, details: { user: `<@${id}>` } });
}

test('0007 fills in whose stored cooldowns are; everything else is no one’s', async () => {
  const old = openDb('sqlite::memory:');
  for (const [name, m] of Object.entries(migrations)) {
    if (name === '0007_user_data')
      for (const key of [`cooldown:u:${ALICE}:daily`, `cooldown:g:${GUILD}:draw`, 'cooldown:b:all'])
        await sql`insert into timers (key, kind, owner, due_at) values (${key}, 'cooldown', 'core', ${at})`.execute(old);
    await m.up(old);
  }
  const rows = await old.selectFrom('timers').select(['key', 'user_id']).orderBy('key').execute();
  assert.deepEqual(
    rows.map((r) => r.user_id),
    ['', '', ALICE],
  );
  await old.destroy();
});

test('every column that says who did something is known to the deletion', async () => {
  const tables = (await db.introspection.getTables()).filter((t) => (DATA_TABLES as readonly string[]).includes(t.name));
  const found = tables.flatMap((t) => t.columns.filter((c) => c.name.endsWith('_by')).map((c) => `${t.name}.${c.name}`));
  assert.deepEqual(
    [...new Set(found)].sort(),
    Object.entries(BY_COLUMNS)
      .flatMap(([t, cs]) => cs.map((c) => `${t}.${c}`))
      .sort(),
  );
});

test('a user: counted, then gone from every table and from memory; another user’s rows are untouched', async () => {
  await fill(ALICE, 'a');
  await fill(BOB, 'b');
  const d = await userData(ALICE);
  assert.deepEqual(
    [d.entries, d.servers, d.jobs, d.cooldowns, d.rules, d.denies, d.auditBy, d.auditAbout, d.changed],
    [[{ name: 'games', n: 2 }], 1, [{ name: 'games', n: 1 }], 1, 1, 1, 1, 1, 10],
  );
  const bobs = await naming(BOB);
  assert.ok(bobs.length > 10);
  assert.deepEqual(await deleteUserData(ALICE), { entries: 2, jobs: 1, rules: 1, running: false });
  assert.deepEqual(await naming(ALICE), []);
  assert.deepEqual(await naming(BOB), bobs);
  assert.ok(!rulesIn(GUILD).some((r) => r.principal.id === ALICE));
  assert.equal(rulesIn(GUILD).length, 3);
  await loadRules();
  assert.equal(rulesIn(GUILD).length, 3, 'memory is what the database says');

  // Not "the bot", and what they stopped stays stopped.
  const log = await recentAudit();
  assert.ok(log.some((r) => r.actor === 'deleted user' && r.actor_id === ''));
  const ban = log.find((r) => r.action === 'ban' && !r.target.includes(BOB))!;
  assert.equal(ban.actor, 'root');
  assert.deepEqual([ban.target, JSON.parse(ban.details)], ['deleted user', { user: '<@deleted user>' }]);
  const stopped = (await stoppedPlugins()).get('local/pa')!;
  assert.equal(stopped.by, 'deleted user');
});

test('deleted while a plugin they stopped is starting: a failed start stops it again without their name', async () => {
  await db.insertInto('plugins_enabled').values({ path: 'local/gone', enabled_at: '2026-01-01', enabled_by: 'root (1)' }).execute();
  await setStopped('local/gone', `alice (${ALICE})`);
  await setStopped('local/gone', null); // the start
  await deleteUserData(ALICE);
  await stopAgain('local/gone');
  assert.equal((await stoppedPlugins()).get('local/gone')!.by, 'deleted user');
  await db.deleteFrom('plugins_enabled').where('path', '=', 'local/gone').execute();
});

test('what mentions a user is reported and kept; a short number is no user', async () => {
  await createStore('raffle').set('players', [ALICE, BOB]);
  await db
    .insertInto('settings')
    .values({ guild_id: '', scope: 'tickets', key: 'owner', value: JSON.stringify(ALICE), updated_at: at, updated_by: null })
    .execute();
  await db
    .insertInto('timers')
    .values({ key: 'job:raffle:draw', kind: 'job', owner: 'raffle', guild_id: '', due_at: at, payload: JSON.stringify([ALICE]) })
    .execute();
  await mkdir(join(dir, 'config'), { recursive: true });
  await writeFile(join(dir, 'config', 'tickets.yaml'), `staff: "${ALICE}"\n`);
  const { mentions } = await userData(ALICE);
  assert.deepEqual(mentions, {
    settings: ['tickets.owner'],
    entries: [{ name: 'raffle', n: 1 }],
    jobs: [{ name: 'raffle', n: 1 }],
    files: ['tickets.yaml'],
  });
  await deleteUserData(ALICE);
  assert.equal((await naming(ALICE)).length, 3);
  await assert.rejects(deleteUserData('1'), /isn't a user ID/);
});

test('an ID inside a longer one is not that user: neither counted nor rewritten', async () => {
  const longer = [`${ALICE}7`, `7${ALICE}`, `7${ALICE}7`];
  for (const id of longer) {
    await audit('mod', { action: 'ban', actor: { id: ROOT, username: 'root' }, target: id, details: { user: `<@${id}>`, n: 1 } });
    await createStore('raffle').set(`p:${id}`, [id]);
    await db
      .insertInto('timers')
      .values({ key: `job:raffle:${id}`, kind: 'job', owner: 'raffle', guild_id: '', due_at: at, payload: JSON.stringify([id]) })
      .execute();
    await db
      .insertInto('settings')
      .values({ guild_id: '', scope: 'tickets', key: `k${id}`, value: JSON.stringify(id), updated_at: at, updated_by: null })
      .execute();
  }
  await mkdir(join(dir, 'config'), { recursive: true });
  await writeFile(join(dir, 'config', 'tickets.yaml'), `staff: "${longer[0]}"\n`);
  const none = await userData(ALICE);
  assert.equal(none.auditAbout, 0);
  assert.deepEqual(none.mentions, { settings: [], entries: [], jobs: [], files: [] });

  // Beside a longer one, in the same text.
  await audit('mod', {
    action: 'warn',
    actor: { id: ROOT, username: 'root' },
    target: `${ALICE},${longer[0]}`,
    details: { a: longer[1], b: ALICE },
  });
  assert.equal((await userData(ALICE)).auditAbout, 1);
  const others = async () => await db.selectFrom('audit_log').selectAll().where('action', '=', 'ban').orderBy('target').execute();
  const before = await others();
  await deleteUserData(ALICE);
  assert.deepEqual(await others(), before);
  const mixed = await db.selectFrom('audit_log').selectAll().where('action', '=', 'warn').executeTakeFirstOrThrow();
  assert.equal(mixed.target, `deleted user,${longer[0]}`);
  assert.deepEqual(JSON.parse(mixed.details), { a: longer[1], b: 'deleted user' });
});

test('a failed deletion changes nothing, in the database or in memory', async () => {
  await fill(ALICE, 'a');
  const before = await dump();
  await sql`alter table audit_log rename to audit_log_x`.execute(db);
  try {
    await assert.rejects(deleteUserData(ALICE));
  } finally {
    await sql`alter table audit_log_x rename to audit_log`.execute(db);
  }
  assert.deepEqual(await dump(), before);
  assert.ok(rulesIn(GUILD).some((r) => r.principal.id === ALICE));
});

test('deleting a user, a guild or a plugin ends its cooldowns in memory too, and only its own', async () => {
  resetCooldowns();
  const OTHER = '200000000000000002';
  const cmd = (name: string, origin: string) => ({ name, origin });
  const own = cmd('daily', 'local/games');
  const raid = cmd('raid', 'local/games');
  const buy = cmd('buy', 'local/shop');
  const perGuild = { seconds: 50, per: 'guild' } as const;
  const perBot = { seconds: 50, per: 'bot' } as const;
  const take = (userId: string, guildId: string, c: typeof own, limit: Parameters<typeof takeCooldown>[2]) =>
    takeCooldown({ userId, guildId }, c, limit);
  for (const id of [ALICE, BOB]) assert.ok(take(id, GUILD, own, 50).ok);
  for (const g of [GUILD, OTHER]) assert.ok(take(BOB, g, raid, perGuild).ok);
  assert.ok(take(BOB, GUILD, buy, perBot).ok);
  const told = take(ALICE, GUILD, buy, perBot);
  assert.ok(!told.ok && told.warn);

  await deleteUserData(ALICE);
  assert.ok(take(ALICE, GUILD, own, 50).ok);
  assert.ok(!take(BOB, GUILD, own, 50).ok);
  const again = take(ALICE, GUILD, buy, perBot);
  assert.ok(!again.ok && again.warn, 'a shared one stays, but not that they were told of it');

  await deleteGuildData(GUILD);
  assert.ok(take(BOB, GUILD, raid, perGuild).ok);
  assert.ok(!take(BOB, OTHER, raid, perGuild).ok);

  await approve('local/shop', 'h', 'x (1)'); // the path the id was used at
  await deletePluginData('shop');
  assert.ok(take(BOB, GUILD, buy, perBot).ok);
  assert.ok(!take(BOB, OTHER, raid, perGuild).ok);
  resetCooldowns();
});

test("a command still running when its user's data is deleted doesn't store its cooldown again", async () => {
  resetCooldowns();
  const use = takeCooldown({ userId: ALICE }, { name: 'daily', origin: 'local/games' }, 86_400);
  assert.ok(use.ok);
  await deleteUserData(ALICE);
  use.commit();
  await new Promise((r) => setTimeout(r, 50)); // a write would be fire-and-forget
  assert.deepEqual(await naming(ALICE), []);
  resetCooldowns();
});

/** Run `!root data <name>`; the prompt is answered with `answer`. */
async function run(name: string, options: Record<string, unknown>, { answer = '✅', user = ROOT, guilds = [] as string[] } = {}) {
  const client = Object.assign(new EventEmitter(), { guilds: new Map(guilds.map((g) => [g, {}])) }) as unknown as Client;
  const replies: string[] = [];
  const ctx = {
    user: { id: user, username: 'boss' },
    client,
    prefix: '!',
    options,
    reply: async (content: unknown) => {
      replies.push(cardText(content));
      return {
        id: 'prompt',
        react: async (emoji: string) => {
          if (emoji === '❌')
            setImmediate(() => client.emit(Events.MessageReactionAdd, { messageId: 'prompt', userId: user, emoji: { name: answer } }));
        },
        edit: async (m: unknown) => void replies.push(editText(m)),
        removeAllReactions: async () => {},
      };
    },
  };
  await dataGroup.subcommands!.find((c) => c.name === name)!.run!(ctx as never);
  return replies;
}

test('!root data user: shows, asks, deletes; neither the result nor the audit log names them', async () => {
  await fill(ALICE, 'a');
  const [shown, ...more] = await run('user', { user: `<@${ALICE}>` });
  assert.equal(more.length, 0);
  assert.match(
    shown!,
    /Plugin data \(in 1 server\): `games`: 2 entries\nScheduled jobs: `games`: 1 job\n1 stored cooldown\n1 server rule naming them/,
  );
  assert.match(shown!, /`permissions\.yaml`: `admin`/);
  assert.match(shown!, /--delete` deletes it/);

  assert.match((await run('user', { user: ALICE, delete: true }, { answer: '❌' })).at(-1)!, /^Cancelled\nNothing was deleted\./);
  assert.equal((await userData(ALICE)).rules, 1);
  const done = (await run('user', { user: ALICE, delete: true })).at(-1)!;
  assert.match(done, /^Deleted that user's data\n2 entries of plugin data, 1 job, 1 server rule\./);
  assert.ok(!done.includes(ALICE));
  assert.deepEqual(await naming(ALICE), []);
  assert.ok((await recentAudit()).some((r) => r.action === 'data.user.delete' && r.actor_id === ROOT));
  assert.match((await run('user', { user: ALICE, delete: true }))[0]!, /^Nothing is stored about/);
  for (const bad of ['alice', `<@&${ALICE}>`, '12']) assert.match((await run('user', { user: bad }))[0]!, /isn't a user/);
});

test('deleting your own data: the entry about it does not name you again', async () => {
  await fill(ALICE, 'a');
  await run('user', { user: ALICE, delete: true }, { user: ALICE });
  assert.deepEqual(await naming(ALICE), []);
});

test('!root data plugin: refused while it is enabled, stopped included; then only its own data goes', async () => {
  const at_ = join(dir, 'local', 'shop');
  await mkdir(at_, { recursive: true });
  await writeFile(join(at_, 'package.json'), JSON.stringify({ version: '1.0.0', barista: { api: '1.0', fluxer: '3', id: 'shop' } }));
  await writeFile(join(at_, 'index.ts'), 'export default () => ({ commands: [] });\n');
  await createStore('shop').set('stock', 1);
  await createStore('shop2').set('stock', 1);
  for (const scope of ['shop', 'shop2'])
    await db.insertInto('settings').values({ guild_id: '', scope, key: 'k', value: '1', updated_at: at, updated_by: null }).execute();
  await loadSettings();
  for (const id of ['shop', 'shop2']) {
    await switchPlugin(GUILD, id, false, 'x (1)');
    await setRule(
      GUILD,
      { target: { type: 'plugin', name: id }, principal: { type: 'everyone', id: '' }, effect: 'deny', grants: [] },
      'x (1)',
    );
  }
  await enablePlugin(await findPlugin('shop'), 'x (1)');
  await setStopped('local/shop', 'x (1)');
  assert.match((await run('plugin', { id: 'shop' }))[0]!, /^Stored under `shop`/);
  assert.match(
    (await run('plugin', { id: 'shop', delete: true }))[0]!,
    /^Can't delete the data of `shop`\n`local\/shop` has this id and is enabled/,
  );
  await db.deleteFrom('plugins_enabled').execute();
  assert.match(
    (await run('plugin', { id: 'shop', delete: true })).at(-1)!,
    /^Deleted the data of `shop`\n1 entry, 1 setting, 0 jobs, 2 server rules/,
  );
  assert.equal(await createStore('shop').get('stock'), undefined);
  assert.equal(await createStore('shop2').get('stock'), 1);
  assert.equal(storedValue('shop', 'k'), undefined);
  assert.equal(storedValue('shop2', 'k'), 1);
  assert.deepEqual([...switchedOff(GUILD)], ['shop2']);
  assert.deepEqual(
    rulesIn(GUILD).map((r) => r.target.name),
    ['shop2'],
  );
  assert.match((await run('plugin', { id: 'shop' }))[0]!, /^Nothing is stored under `shop`/);
  assert.match((await run('plugin', { id: 'core', delete: true }))[0]!, /the bot's own/);
  assert.equal((await deletePluginData('never')).entries, 0);
});

test('!root data plugin: its cooldowns and dependency approval go too, by the paths it was used at; others’ stay', async () => {
  await approve('local/shop', 'h', 'x (1)'); // on disk
  await approve('gh-x-y/shop', 'h', 'x (1)'); // gone, its folder had the id's name
  await approve('local/renamed', 'h', 'x (1)'); // gone, root gave it the id
  await approve('gh-x-y/shop2', 'h', 'x (1)');
  await approve('local/elsewhere', 'h', 'x (1)');
  await db.insertInto('plugin_ids').values({ path: 'local/renamed', id: 'shop', set_at: at, set_by: null }).execute();
  await db.insertInto('plugin_ids').values({ path: 'old/shop', id: 'other', set_at: at, set_by: null }).execute();
  await approve('old/shop', 'h', 'x (1)'); // has another id now
  for (const [i, owner] of ['local/shop', 'gh-x-y/shop2', 'core'].entries())
    await db
      .insertInto('timers')
      .values({ key: `cooldown:b:${i}`, kind: 'cooldown', owner, guild_id: '', due_at: at, payload: '{}' })
      .execute();
  const [shown] = await run('plugin', { id: 'shop' });
  assert.match(shown!, /^Stored under `shop`\n\n1 stored cooldown of its commands\.\nThe approval of its dependencies/);
  assert.match(
    (await run('plugin', { id: 'shop', delete: true })).at(-1)!,
    /0 server rules, 1 cooldown, the approval of its dependencies\./,
  );
  const left = await db.selectFrom('plugin_approvals').select('path').orderBy('path').execute();
  assert.deepEqual(left.map((r) => r.path).sort(), ['gh-x-y/shop2', 'local/elsewhere', 'old/shop']);
  assert.equal((await db.selectFrom('timers').select('owner').execute()).length, 2);
});

test('!root data guild: the ones it left; deleted once it has left, from the database and memory; audit entries stay', async () => {
  const OTHER = '200000000000000002';
  const HERE = '200000000000000003';
  for (const g of [GUILD, OTHER]) {
    await createStore('games').guild(g).set('top', 1);
    await createStore('games').guild(g).user(BOB).set('xp', 1);
    await db
      .insertInto('settings')
      .values({ guild_id: g, scope: 'core', key: 'prefix', value: '"?"', updated_at: at, updated_by: null })
      .execute();
    await setRule(
      g,
      { target: { type: 'command', name: 'x' }, principal: { type: 'everyone', id: '' }, effect: 'deny', grants: [] },
      'x (1)',
    );
    await switchPlugin(g, 'shop', false, 'x (1)');
    for (const kind of ['job', 'cooldown'])
      await db
        .insertInto('timers')
        .values({ key: `${kind}:games:${g}`, kind, owner: 'games', guild_id: g, due_at: at, payload: '{}' })
        .execute();
    await audit('community', { action: 'x', guildId: g });
  }
  await createStore('games').set('bot-wide', 1);
  await loadSettings();
  await syncGuilds([{ id: GUILD, name: 'Old `place`' }, { id: OTHER, name: 'Other' }, { id: HERE }]);
  assert.match((await run('guild', {}))[0]!, /has not left any/);
  assert.match((await run('guild', { id: GUILD }))[0]!, /can be deleted once it has left/);
  assert.match((await run('guild', { id: GUILD, delete: true }))[0]!, /^Can't delete .*\nThe bot is in this server/);

  await syncGuilds([{ id: OTHER }, { id: HERE }]);
  assert.match((await run('guild', {}))[0]!, new RegExp(`^Servers the bot left \\(1\\)\n\n\`${GUILD}\``));
  const [shown] = await run('guild', { id: GUILD });
  assert.match(
    shown!,
    /1 setting\nPlugin data \(about 1 user\): `games`: 2 entries\nScheduled jobs: `games`: 1 job\n1 stored cooldown\n1 server rule\n1 plugin switched off/,
  );
  assert.match(shown!, /1 audit log entry from there stays/);
  // Marked as left, but the gateway says it's there.
  assert.match((await run('guild', { id: GUILD, delete: true }, { guilds: [GUILD] }))[0]!, /^Can't delete/);
  assert.match((await run('guild', { id: GUILD, delete: true }, { answer: '❌' })).at(-1)!, /Nothing was deleted/);
  assert.equal((await guildData(GUILD)).settings, 1);

  const others = await naming(OTHER);
  assert.match(
    (await run('guild', { id: GUILD, delete: true })).at(-1)!,
    /^Deleted what was stored .*\n2 entries, 1 setting, 1 job, 2 server rules\./,
  );
  assert.deepEqual(await naming(OTHER), others);
  assert.ok((await naming(GUILD)).every((r) => r.startsWith('audit_log')));
  assert.equal(await createStore('games').get('bot-wide'), 1);
  assert.equal(storedValue('core', 'prefix', GUILD), undefined);
  assert.equal(storedValue('core', 'prefix', OTHER), '?');
  assert.deepEqual([rulesIn(GUILD).length, switchedOff(GUILD).size, rulesIn(OTHER).length, switchedOff(OTHER).size], [0, 0, 1, 1]);
  assert.match((await run('guild', { id: GUILD }))[0]!, /^Nothing is stored for/);
  for (const bad of ['x', '<#1>']) assert.match((await run('guild', { id: bad }))[0]!, /isn't a server's ID/);
  await assert.rejects(deleteGuildData(''), /isn't a server ID/);
});

test('which guilds the bot left is known from the start, and before the database is written', async () => {
  await syncGuilds([{ id: '1' }, { id: '2' }]);
  const syncing = syncGuilds([{ id: '1' }]);
  assert.deepEqual([hasLeft('1'), hasLeft('2'), hasLeft('3')], [false, true, false], 'at once');
  await syncing;
  await syncGuilds([]);
  assert.deepEqual([hasLeft('1'), hasLeft('2')], [false, true], 'an empty list says nothing');
  await loadGuilds();
  assert.deepEqual([hasLeft('1'), hasLeft('2')], [false, true]);
});
