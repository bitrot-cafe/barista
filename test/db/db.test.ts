import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DATA_TABLES } from '../../src/db/schema.js';
import { sql } from 'kysely';
import { describeUrl, migrate, openDb, setDb, type Db } from '../../src/db/index.js';

/*
 * Runs against TEST_DATABASE_URL (default: in-memory SQLite), so CI can run it on Postgres as well.
 *   TEST_DATABASE_URL=postgres://barista:barista@localhost:5432/barista pnpm test
 */
const url = process.env.TEST_DATABASE_URL || 'sqlite::memory:';
const { createStore } = await import('../../src/store.js');
const settings = await import('../../src/settings.js');

let db: Db;
before(async () => {
  db = openDb(url);
  if (url.startsWith('postgres')) {
    await sql`drop table if exists ${sql.join([...DATA_TABLES, 'kysely_migration', 'kysely_migration_lock'].map((t) => sql.table(t)))} cascade`.execute(
      db,
    );
  }
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});

test(`migrations apply and are idempotent (${describeUrl(url)})`, async () => {
  assert.deepEqual(await migrate(db), []); // already applied
  await db.insertInto('settings').values({ guild_id: '', scope: 's', key: 'k', value: '1', updated_at: 'x', updated_by: null }).execute();
  await db.deleteFrom('settings').execute();
});

const GUILD = '1000000000000000001';
const OTHER = '1000000000000000002';

test('settings: env (core only, BARISTA_<KEY>) > guild > bot-wide > default; secrets never stored', async () => {
  const defs = {
    name: { type: 'string', description: 'x', default: 'dflt' },
    count: { type: 'number', description: 'x' },
    flag: { type: 'boolean', description: 'x', required: true },
    api_key: { type: 'string', description: 'x', secret: true },
    greeting: { type: 'string', description: 'x', default: 'hi', perGuild: true },
  } satisfies Record<string, import('../../src/settings.js').SettingDef>;
  assert.deepEqual(settings.defineSettings('core', defs), []);
  await settings.loadSettings();
  assert.deepEqual(settings.resolve('core', 'name'), { value: 'dflt', source: 'default', envName: 'BARISTA_NAME' });

  await settings.setSetting('core', 'name', 'stored', 'tester');
  assert.equal(settings.getSetting('core', 'name'), 'stored');
  await settings.loadSettings(); // survives a reload from the database
  assert.equal(settings.resolve('core', 'name').source, 'db');

  // Env is read when a scope is declared, and wins.
  process.env.BARISTA_NAME = 'from-env';
  settings.defineSettings('core', defs);
  assert.deepEqual(settings.resolve('core', 'name'), { value: 'from-env', source: 'env', envName: 'BARISTA_NAME' });
  await assert.rejects(settings.setSetting('core', 'name', 'x', 't'), /set by BARISTA_NAME/);
  delete process.env.BARISTA_NAME;

  // NAME_FILE (Docker secrets) wins over NAME.
  const dir = await mkdtemp(join(tmpdir(), 'barista-env-'));
  await writeFile(join(dir, 'count'), ' 42\n');
  process.env.BARISTA_COUNT_FILE = join(dir, 'count');
  process.env.BARISTA_COUNT = '1';
  settings.defineSettings('core', defs);
  assert.equal(settings.getSetting('core', 'count'), 42);
  delete process.env.BARISTA_COUNT_FILE;
  delete process.env.BARISTA_COUNT;

  // A bad env value is reported, and ignored rather than thrown on every read.
  process.env.BARISTA_FLAG = '*';
  assert.match(settings.defineSettings('core', defs).join(), /BARISTA_FLAG: `\*` isn't true\/false/);
  assert.equal(settings.resolve('core', 'flag').source, 'missing');
  delete process.env.BARISTA_FLAG;
  process.env.BARISTA_COUNT_FILE = join(dir, 'nope');
  assert.match(settings.defineSettings('core', defs).join(), /BARISTA_COUNT_FILE points at/);
  delete process.env.BARISTA_COUNT_FILE;
  settings.defineSettings('core', defs);

  assert.deepEqual(settings.missingRequired('core'), ['flag']);
  await settings.setSetting('core', 'flag', 'on', 't');
  assert.equal(settings.getSetting('core', 'flag'), true);
  assert.deepEqual(settings.missingRequired('core'), []);

  await assert.rejects(settings.setSetting('core', 'count', 'many', 't'), /isn't a number/);
  await assert.rejects(settings.setSetting('core', 'api_key', 'hunter2', 't'), /is a secret/);
  process.env.BARISTA_API_KEY = 'hunter2';
  settings.defineSettings('core', defs);
  const shown = settings.describeScope('core').find((s) => s.key === 'api_key')!;
  assert.equal(shown.display, '(set)'); // never the value
  delete process.env.BARISTA_API_KEY;
  settings.defineSettings('core', defs);
  const rows = await db.selectFrom('settings').selectAll().where('scope', '=', 'core').execute();
  assert.ok(!rows.some((r) => r.key === 'api_key'), 'secret must not be stored');

  // Per guild: a guild's value, else the bot-wide one, else the default. Bot-wide settings refuse it.
  assert.equal(settings.getSetting('core', 'greeting', GUILD), 'hi');
  await settings.setSetting('core', 'greeting', 'hello', 't');
  await settings.setSetting('core', 'greeting', 'yo', 't', GUILD);
  await settings.loadSettings();
  assert.deepEqual(settings.resolve('core', 'greeting', GUILD), { value: 'yo', source: 'guild', envName: 'BARISTA_GREETING' });
  assert.equal(settings.getSetting('core', 'greeting', OTHER), 'hello');
  assert.equal(settings.getSetting('core', 'greeting'), 'hello');
  await assert.rejects(settings.setSetting('core', 'name', 'x', 't', GUILD), /bot-wide setting/);
  await settings.unsetSetting('core', 'greeting', GUILD);
  assert.equal(settings.getSetting('core', 'greeting', GUILD), 'hello');

  await settings.unsetSetting('core', 'name');
  assert.equal(settings.resolve('core', 'name').source, 'default');
  // Plugins never read the environment: no variable, and a set one is ignored.
  assert.deepEqual(settings.defineSettings('plugin-x', { name: { type: 'string', description: 'x', default: 'd' } }), []);
  process.env.PLUGIN_X_NAME = 'from-env';
  process.env.BARISTA_NAME = 'from-env';
  settings.defineSettings('plugin-x', settings.definitionsOf('plugin-x'));
  assert.deepEqual(settings.resolve('plugin-x', 'name'), { value: 'd', source: 'default', envName: '' });
  delete process.env.PLUGIN_X_NAME;
  delete process.env.BARISTA_NAME;
  // A core key whose name would read one of the bot's own variables is a problem: BARISTA_TOKEN, and
  // BARISTA_PERMISSIONS (whose _FILE form is the permissions file's path).
  const reserved = settings.defineSettings('core', {
    token: { type: 'string', description: 'x' },
    permissions: { type: 'string', description: 'x' },
    plugins_dir: { type: 'string', description: 'x' },
    fine: { type: 'string', description: 'x' },
  });
  assert.equal(reserved.length, 3, reserved.join('\n'));
  assert.match(reserved.join(), /token: its environment variable BARISTA_TOKEN clashes with the bot's own BARISTA_TOKEN/);
  assert.match(
    reserved.join(),
    /permissions: its environment variable BARISTA_PERMISSIONS clashes with the bot's own BARISTA_PERMISSIONS_FILE/,
  );
  // A secret can't be per guild.
  assert.match(
    settings.defineSettings('bad', { t: { type: 'string', description: 'x', secret: true, perGuild: true } }).join(),
    /secret can't be perGuild/,
  );
});

test('settings: url type', () => {
  assert.equal(settings.parseValue('url', ' https://example.com/help '), 'https://example.com/help');
  for (const bad of ['example.com', 'javascript:alert(1)', 'ftp://x', ''])
    assert.throws(() => settings.parseValue('url', bad), /http\(s\) URL/, bad);
});

test('store: namespaced, per guild, JSON values, prefix listing is literal and case-sensitive', async () => {
  const a = createStore('plugin-a');
  const b = createStore('plugin-b');
  await a.set('user:1', { n: 1 });
  await a.set('user:2', [1, 'two']);
  await a.set('User:3', true);
  await a.set('user_%x', 'wild');
  await b.set('user:1', 'other plugin');
  assert.deepEqual(await a.get('user:1'), { n: 1 });
  assert.equal(await b.get('user:1'), 'other plugin');
  assert.equal(await a.get('missing'), undefined);
  assert.deepEqual(
    (await a.list('user:')).map((e) => e.key),
    ['user:1', 'user:2'],
  ); // not User:3, not user_%x
  assert.deepEqual(
    (await a.list('user_%')).map((e) => e.key),
    ['user_%x'],
  ); // % and _ are literal
  await a.set('user:1', { n: 2 }); // upsert
  assert.deepEqual(await a.get('user:1'), { n: 2 });

  // A guild's store is separate from the bot-wide one and from other guilds'.
  const g = a.guild(GUILD);
  await g.set('user:1', 'guild value');
  await a.guild(OTHER).set('user:9', 'other guild');
  assert.equal(await g.get('user:1'), 'guild value');
  assert.deepEqual(await a.get('user:1'), { n: 2 });
  assert.deepEqual(
    (await g.list()).map((e) => e.key),
    ['user:1'],
  );
  await g.set('user:1', 'updated'); // upsert within the guild
  assert.equal(await g.get('user:1'), 'updated');
  await g.delete('user:1');
  assert.equal(await g.get('user:1'), undefined);
  assert.deepEqual(await a.get('user:1'), { n: 2 });
  assert.throws(() => a.guild('not-an-id'), /isn't a guild ID/);

  await a.delete('user:1');
  assert.equal(await a.get('user:1'), undefined);
  assert.equal(await b.get('user:1'), 'other plugin');
});

test('store: per-user entries, and deleting everything about a user', async () => {
  const { deleteUserData, holdsAnything, userData } = await import('../../src/data.js');
  const U = '1234567890123456789';
  const a = createStore('plugin-a');
  await a.user(U).set('xp', 10);
  await a.guild(GUILD).user(U).set('warnings', 2);
  await createStore('plugin-b').user(U).set('tz', 'UTC');
  await a.set('xp', 'bot-wide, not about the user');
  assert.equal(await a.user(U).get('xp'), 10);
  assert.equal(await a.get('xp'), 'bot-wide, not about the user');
  assert.equal(await a.guild(GUILD).user(U).get('warnings'), 2);
  assert.equal(await a.user(U).guild(GUILD).get('warnings'), 2); // order doesn't matter
  assert.deepEqual((await userData(U)).entries, [
    { name: 'plugin-a', n: 2 },
    { name: 'plugin-b', n: 1 },
  ]);
  assert.equal((await deleteUserData(U)).entries, 3);
  assert.equal(holdsAnything(await userData(U)), false);
  assert.equal(await a.get('xp'), 'bot-wide, not about the user');
  assert.throws(() => a.user('me'), /isn't a user ID/);
});

test('store: listUsers reads one key from every user, in this guild only, never bot-wide or other plugins', async () => {
  const U1 = '1234567890123456781';
  const U2 = '1234567890123456782';
  const a = createStore('plugin-lu');
  await a.guild(GUILD).user(U2).set('r:k:000160', 400);
  await a.guild(GUILD).user(U1).set('r:k:000160', 415);
  await a.guild(GUILD).user(U1).set('r:k:000161', 300);
  await a.guild(GUILD).user(U1).set('other', 1);
  await a.guild(GUILD).set('r:k:000160', 'guild-wide, no user');
  await a.guild(OTHER).user(U1).set('r:k:000160', 1);
  await a.user(U1).set('r:k:000160', 2);
  await createStore('plugin-lu2').guild(GUILD).user(U1).set('r:k:000160', 3);
  assert.deepEqual(await a.guild(GUILD).listUsers('r:k:'), [
    { userId: U1, key: 'r:k:000160', value: 415 },
    { userId: U2, key: 'r:k:000160', value: 400 },
    { userId: U1, key: 'r:k:000161', value: 300 },
  ]);
  assert.deepEqual(await a.listUsers('r:'), [{ userId: U1, key: 'r:k:000160', value: 2 }], 'bot-wide user entries');
  await assert.rejects(a.guild(GUILD).user(U1).listUsers(), /already narrowed to one user/);
});

test('audit log: written, read newest first, per guild; a failed write never throws', async () => {
  const { audit, recentAudit } = await import('../../src/audit.js');
  await audit('admin', { action: 'setting.set', actor: { id: '1', username: 'yalc' }, target: 'core.status', details: { value: 'hi' } });
  await new Promise((r) => setTimeout(r, 5));
  await audit('modlog', { action: 'ban', actor: { id: '2', username: 'chris' }, guildId: GUILD, target: '3' });
  const all = await recentAudit();
  assert.deepEqual(
    all.map((r) => r.action),
    ['ban', 'setting.set'],
  );
  assert.deepEqual(JSON.parse(all[1]!.details), { value: 'hi' });
  assert.deepEqual(
    (await recentAudit({ guildId: GUILD })).map((r) => r.source),
    ['modlog'],
  );
  assert.deepEqual(
    (await recentAudit({ guildId: '' })).map((r) => r.source),
    ['admin'],
  );
  setDb(null); // no database: the write fails, is logged, and doesn't throw
  await audit('admin', { action: 'x' });
  setDb(db);
});

test('settings: pattern and env-less settings (the prefix)', async () => {
  const problems = settings.defineSettings('pat', {
    prefix: { type: 'string', description: 'x', default: '!', env: false, perGuild: true, pattern: '\\S{1,8}' },
  });
  assert.deepEqual(problems, []);
  process.env.PAT_PREFIX = '??'; // no env variable for it: ignored
  settings.defineSettings('pat', settings.definitionsOf('pat'));
  assert.equal(settings.getSetting('pat', 'prefix'), '!');
  delete process.env.PAT_PREFIX;
  await assert.rejects(settings.setSetting('pat', 'prefix', 'two words', 't', GUILD), /isn't allowed here/);
  assert.equal(await settings.setSetting('pat', 'prefix', '??', 't', GUILD), '??');
  assert.equal(settings.getSetting('pat', 'prefix', GUILD), '??');
  assert.match(
    settings.defineSettings('pat2', { p: { type: 'string', description: 'x', pattern: '(' } }).join(),
    /isn't a valid regular expression/,
  );
  // A secret's bad env value isn't quoted (the problem goes to the console and the log channel).
  process.env.BARISTA_SECRET_KEY = 'hunter2 oops';
  const secret = settings
    .defineSettings('core', { secret_key: { type: 'string', description: 'x', secret: true, pattern: '^\\S+$' } })
    .join();
  delete process.env.BARISTA_SECRET_KEY;
  assert.match(secret, /BARISTA_SECRET_KEY: the value isn't a valid string matching/);
  assert.doesNotMatch(secret, /hunter2/);
});

test('settings: patterns match the whole value; defaults are checked; stored values that no longer fit are ignored', async () => {
  // Unanchored as written, matched as a whole: "abc" alone, not "xabcx".
  settings.defineSettings('anch', { k: { type: 'string', description: 'x', pattern: 'abc|def' } });
  await assert.rejects(settings.setSetting('anch', 'k', 'xabcx', 't'), /isn't allowed here/);
  assert.equal(await settings.setSetting('anch', 'k', 'def', 't'), 'def');

  const bad = settings.defineSettings('defs', {
    n: { type: 'number', description: 'x', default: 'abc' as never },
    i: { type: 'id', description: 'x', default: 'not-an-id' },
    p: { type: 'string', description: 'x', default: 'two words', pattern: '\\S+' },
    ok: { type: 'boolean', description: 'x', default: false },
  });
  assert.equal(bad.length, 3);
  assert.match(bad.join('\n'), /n: the default "abc" isn't a valid number/);
  assert.match(bad.join('\n'), /p: the default "two words" isn't a valid string matching/);

  // A plugin's v1 stored a string; v2 declares a number: the old value is ignored, not returned as a string.
  settings.defineSettings('ver', { limit: { type: 'string', description: 'x' } });
  await settings.setSetting('ver', 'limit', 'lots', 't');
  settings.defineSettings('ver', { limit: { type: 'number', description: 'x', default: 5 } });
  assert.deepEqual([settings.getSetting('ver', 'limit'), settings.resolve('ver', 'limit').source], [5, 'default']);
  await settings.loadSettings(); // and the same after a restart
  assert.equal(settings.getSetting('ver', 'limit'), 5);

  settings.forgetSettings('ver');
  assert.ok(!settings.scopes().includes('ver'));
});

test('cooldowns over a minute survive a restart (stored in timers)', async () => {
  const { loadCooldowns, resetCooldowns, takeCooldown } = await import('../../src/cooldown.js');
  resetCooldowns();
  const now = Date.now();
  const daily = { seconds: 86_400, per: 'guild' } as const;
  const lotto = takeCooldown({ userId: '1', guildId: GUILD }, { name: 'lotto', origin: 'local/lotto' }, daily, now);
  const short = takeCooldown({ userId: '1', guildId: GUILD }, { name: 'short' }, 30, now);
  const refunded = takeCooldown({ userId: '1', guildId: GUILD }, { name: 'raffle' }, daily, now);
  assert.ok(lotto.ok && short.ok && refunded.ok);
  lotto.commit();
  short.commit(); // not stored: under a minute
  refunded.release(); // never stored
  await new Promise((r) => setTimeout(r, 50)); // the write is fire-and-forget
  const rows = await db.selectFrom('timers').selectAll().execute();
  assert.deepEqual(
    rows.map((r) => [r.key, r.kind, r.owner, r.guild_id]),
    [[`cooldown:g:${GUILD}:lotto`, 'cooldown', 'local/lotto', GUILD]],
  );

  resetCooldowns(); // "restart"
  await loadCooldowns(now + 1000);
  const again = takeCooldown({ userId: '2', guildId: GUILD }, { name: 'lotto' }, daily, now + 1000);
  assert.equal(again.ok, false);
  await loadCooldowns(now + 86_401_000); // expired rows are dropped
  assert.equal((await db.selectFrom('timers').selectAll().execute()).length, 0);
});

test('guilds: synced from the complete list at Ready; an empty list never marks everything as left', async () => {
  const { syncGuilds } = await import('../../src/guilds.js');
  await db.deleteFrom('guilds').execute();
  // First start with existing guilds, no GuildCreate: they're recorded.
  await syncGuilds([
    { id: '1', name: 'one' },
    { id: '2', name: 'two' },
  ]);
  const first = await db.selectFrom('guilds').selectAll().orderBy('guild_id').execute();
  assert.deepEqual(
    first.map((r) => [r.guild_id, r.name, r.left_at]),
    [
      ['1', 'one', ''],
      ['2', 'two', ''],
    ],
  );

  // Next start: guild 2 removed the bot while it was offline; guild 1 is in an outage (stub, no name).
  assert.deepEqual(await syncGuilds([{ id: '1' }]), ['2']);
  const second = await db.selectFrom('guilds').selectAll().orderBy('guild_id').execute();
  assert.equal(second[0]!.name, 'one'); // a stub doesn't blank the name
  assert.equal(second[0]!.joined_at, first[0]!.joined_at); // still the same stay
  assert.notEqual(second[1]!.left_at, '');

  // An empty list while guilds are recorded: skipped, nothing marked.
  assert.deepEqual(await syncGuilds([]), []);
  assert.equal((await db.selectFrom('guilds').select('left_at').where('guild_id', '=', '1').executeTakeFirstOrThrow()).left_at, '');
});

test('describeUrl: no part of a password is shown, however odd it or the URL is', () => {
  for (const [given, shown] of [
    ['postgres://bot:pw@db:5432/barista', 'postgres://bot:***@db:5432/barista'],
    ['postgres://bot:p@ss@w0rd@db/barista', 'postgres://bot:***@db/barista'],
    ['postgres://bot:p/a?b#c@d@db/barista', 'postgres://bot:***@db/barista'], // doesn't parse
    ['postgres://bot:12/3@db/barista', 'postgres://bot:***@db/barista'], // parses, as another host
    ['postgres://:pw@db/barista', 'postgres://:***@db/barista'],
    ['postgres://me@corp:pw@db/barista', 'postgres://me@corp:***@db/barista'],
    ['postgres://db/barista?user=bot&password=p%40w&sslmode=no-verify', 'postgres://db/barista?user=bot&password=***&sslmode=no-verify'],
    ['postgres://bot@db:5432/barista', 'postgres://bot@db:5432/barista'],
    ['postgres://db:5432/barista', 'postgres://db:5432/barista'],
    ['sqlite:data/barista.db', 'sqlite:data/barista.db'],
  ])
    assert.equal(describeUrl(given!), shown);
});

test('store: a prefix is taken literally, whatever is in it', async () => {
  const s = createStore('prefixes');
  const u = s.user('42');
  const keys = [
    '🎲:a',
    '🎲:b',
    '🎲',
    '🎳:a',
    'a%b',
    'a_b',
    'axb',
    'A%b',
    'é:1',
    'e:1',
    'z\u{10FFFF}1',
    'z\u{10FFFF}2',
    '\u{D7FF}x',
    '\u{E000}x',
  ];
  for (const k of keys) {
    await s.set(k, k);
    await u.set(k, k);
  }
  for (const prefix of ['🎲', '🎲:', 'a%', 'a_', 'a', 'A', 'é', 'e', 'z\u{10FFFF}', '\u{D7FF}', '\u{10FFFF}', '%', '_', '\\', "'"]) {
    const expected = keys.filter((k) => k.startsWith(prefix)).sort();
    assert.deepEqual((await s.list(prefix)).map((r) => r.key).sort(), expected, prefix);
    assert.deepEqual((await s.listUsers(prefix)).map((r) => r.key).sort(), expected, `listUsers ${prefix}`);
  }
  await db.deleteFrom('kv').where('namespace', '=', 'prefixes').execute();
});
