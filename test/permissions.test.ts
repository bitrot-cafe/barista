import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { Caller } from '../src/context.js';
import type { BotCommand } from '../src/registry.js';
import type { Principal, Target } from '../src/rules.js';

/* Who may run what, asked of checkAccess directly (rules.test.ts goes through typed commands). */

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-permissions-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { canEmbed, checkAccess, everyday, permissionErrorReply, targetsOf, usable } = await import('../src/permissions.js');
const { newLoad } = await import('../src/guard.js');
const { loadRules, setRule, switchPlugin } = await import('../src/rules.js');
const { setApplicationOwner, setRoles } = await import('../src/roles.js');

const conn = openDb('sqlite::memory:');
await migrate(conn);
setDb(conn);
after(async () => {
  setDb(null);
  await conn.destroy();
});

const [G, OTHER] = ['2000', '3000'];
const [USER, ROOT, ADMIN] = ['11', '16', '77'];
const [ROLE, ROLE2] = ['501', '502'];
const [CHANNEL, ELSEWHERE, THREAD, CATEGORY] = ['601', '602', '603', '604'];
setRoles(`roles:\n  admin:\n    users: ["${ADMIN}"]\n`);
setApplicationOwner(ROOT);

const channels = new Map(
  [
    { id: CHANNEL, parentId: CATEGORY, thread: false },
    { id: ELSEWHERE, parentId: null, thread: false },
    { id: THREAD, parentId: CHANNEL, thread: true },
  ].map((c) => [c.id, { ...c, isThread: () => c.thread }]),
);

type Who = { user?: string; roles?: string[]; can?: string[]; channel?: string; guild?: string | null; bot?: string[] };
/** Someone in a channel. `can`: their permissions there; `bot`: the bot's. */
function caller({ user = USER, roles = [], can = [], channel = CHANNEL, guild = G, bot = [] }: Who = {}) {
  const having = (list: string[]) => ({ permissionsIn: () => ({ has: (p: string) => list.includes(p) }) });
  const member = { user: { id: user }, roles: { roleIds: roles }, ...having(can) };
  return {
    user: { id: user },
    guildId: guild,
    channelId: channel,
    client: { channels: { resolve: async () => null } },
    guild: async () => (guild ? { id: guild, channels, members: { me: having(bot) } } : null),
    member: async () => (guild ? member : null),
  } as unknown as Caller;
}

const load = newLoad('local/quotes', 'quotes');
const quote: BotCommand = { name: 'quote add', description: 'x', run: async () => {}, load, origin: load.path };
const guarded: BotCommand = { ...quote, name: 'addemote', userPermissions: ['CreateExpressions'] };

/** "ok", or why not. */
const asks = async (command: BotCommand, who?: Who) => {
  const access = await checkAccess(caller(who), command);
  return access.ok ? 'ok' : access.why;
};
const target = (name: string): Target => (name.startsWith('plugin:') ? { type: 'plugin', name: name.slice(7) } : { type: 'command', name });
const rule = (effect: 'allow' | 'deny', type: Principal['type'], id: string, name: string, grants: string[] = [], guild = G) =>
  setRule(guild, { effect, principal: { type, id }, target: target(name), grants: grants as never }, 't');

beforeEach(async () => {
  await conn.deleteFrom('guild_rules').execute();
  await conn.deleteFrom('guild_plugins_off').execute();
  await loadRules();
});

test('no rules: everyone, but for what the command itself asks', async () => {
  assert.equal(await asks(quote), 'ok');
  assert.equal(await asks(guarded), 'permissions');
  assert.equal(await asks(guarded, { can: ['CreateExpressions'] }), 'ok');
  assert.equal(await asks(guarded, { user: ROOT }), 'ok');
  assert.equal(await asks(guarded, { guild: null }), 'guild');
  assert.equal(await asks(quote, { guild: null }), 'ok');
  assert.equal(await asks({ ...quote, botPermissions: ['BanMembers'] }, { user: ROOT }), 'permissions', 'the bot’s own are always checked');
  assert.equal(await asks({ ...quote, botPermissions: ['BanMembers'] }, { bot: ['BanMembers'] }), 'ok');
});

test('a bot role: only its holders; a server’s rules don’t reach the command', async () => {
  const admin: BotCommand = { ...quote, name: 'admin fix', requiredRole: 'admin' };
  await rule('allow', 'user', USER, 'admin fix');
  await rule('deny', 'everyone', '', 'admin fix');
  await switchPlugin(G, 'quotes', false, 't');
  assert.equal(await asks(admin), 'role');
  assert.equal(await asks(admin, { user: ADMIN }), 'ok');
  assert.equal(await asks(admin, { user: ROOT }), 'ok');
  assert.equal(await asks({ ...admin, requiredRoles: ['admin', 'root'] }, { user: ADMIN }), 'role');
  assert.equal(everyday(admin), false);
  assert.equal(everyday({ ...quote, name: 'community rules' }), false);
  assert.equal(everyday({ ...quote, name: 'communityevents' }), true);
});

test('plugin off in a guild: nobody there, root too, and nothing is said; elsewhere and in DMs it works', async () => {
  await switchPlugin(G, 'quotes', false, 't');
  for (const who of [{}, { user: ROOT }, { user: ADMIN }]) assert.equal(await asks(quote, who), 'off');
  assert.deepEqual(await checkAccess(caller(), quote), { ok: false, why: 'off', say: null });
  assert.equal(await asks(quote, { guild: OTHER }), 'ok');
  assert.equal(await asks(quote, { guild: null }), 'ok');
  await switchPlugin(G, 'quotes', true, 't');
  assert.equal(await asks(quote), 'ok');
});

test('who: by user, by role, everyone; user before role before everyone; deny wins among roles', async () => {
  await rule('deny', 'everyone', '', 'quote');
  assert.equal(await asks(quote), 'who');
  await rule('allow', 'role', ROLE, 'quote');
  assert.equal(await asks(quote), 'who');
  assert.equal(await asks(quote, { roles: [ROLE] }), 'ok');
  await rule('deny', 'role', ROLE2, 'quote');
  assert.equal(await asks(quote, { roles: [ROLE, ROLE2] }), 'who');
  await rule('allow', 'user', USER, 'quote');
  assert.equal(await asks(quote, { roles: [ROLE2] }), 'ok');
  assert.equal(await asks(quote, { user: '12', roles: [ROLE2] }), 'who');
  await rule('deny', 'user', USER, 'quote add');
  assert.equal(await asks(quote, { roles: [ROLE] }), 'who', 'the subcommand before its group');
  assert.equal(await asks(quote, { user: ROOT }), 'ok');
  assert.equal(await asks(quote, { guild: OTHER }), 'ok', 'another guild has its own rules');
});

test('where: by channel, its category and everywhere; a thread as its channel; said nowhere; a who-allow doesn’t open it', async () => {
  await rule('deny', 'everywhere', '', 'plugin:quotes');
  await rule('allow', 'user', USER, 'quote');
  assert.deepEqual((await checkAccess(caller(), quote)) as { say: unknown; why: string }, {
    ok: false,
    why: 'where',
    say: null,
    by: { effect: 'deny', principal: { type: 'everywhere', id: '' }, target: target('plugin:quotes'), grants: [] },
  });
  await rule('allow', 'category', CATEGORY, 'plugin:quotes');
  assert.equal(await asks(quote), 'ok');
  assert.equal(await asks(quote, { channel: ELSEWHERE }), 'where');
  assert.equal(await asks(quote, { channel: THREAD }), 'ok');
  await rule('deny', 'channel', CHANNEL, 'plugin:quotes');
  assert.equal(await asks(quote, { channel: THREAD }), 'where');
  await rule('allow', 'channel', THREAD, 'plugin:quotes');
  assert.equal(await asks(quote, { channel: THREAD }), 'ok');
  assert.equal(await asks(quote, { channel: CHANNEL, user: ROOT }), 'ok');
});

test('a grant lifts the permissions it names, for whom it names; an allow without one lifts nothing', async () => {
  await rule('allow', 'role', ROLE, 'addemote');
  assert.equal(await asks(guarded, { roles: [ROLE] }), 'permissions');
  await rule('allow', 'role', ROLE, 'addemote', ['CreateExpressions']);
  assert.equal(await asks(guarded, { roles: [ROLE] }), 'ok');
  assert.equal(await asks(guarded), 'permissions');
  const more: BotCommand = { ...guarded, userPermissions: ['CreateExpressions', 'BanMembers'] };
  assert.match(((await checkAccess(caller({ roles: [ROLE] }), more)) as { say: string }).say, /^🔒 You need \*\*Ban members\*\* to/);
  await rule('allow', 'role', ROLE2, 'addemote', ['BanMembers']);
  assert.equal(await asks(more, { roles: [ROLE, ROLE2] }), 'ok', 'both roles’ grants');
  await rule('allow', 'user', USER, 'addemote');
  assert.equal(await asks(more, { roles: [ROLE, ROLE2] }), 'permissions', 'only the step that decides');
  assert.equal(await asks({ ...guarded, botPermissions: ['ManageExpressions'] }, { user: '12', roles: [ROLE] }), 'permissions');
});

test('what can’t be looked up refuses the command, instead of guessing', async () => {
  await assert.rejects(checkAccess(caller({ channel: '699', can: ['CreateExpressions'] }), guarded), /Couldn't load channel 699/);
  await rule('deny', 'role', ROLE, 'quote');
  await assert.rejects(checkAccess({ ...caller(), member: async () => null }, quote), /Couldn't load member/);
  await assert.rejects(checkAccess({ ...caller(), guild: async () => null }, guarded), /Couldn't load (guild|channel)/);
});

test('usable, targets and the small ones', async () => {
  await rule('deny', 'everyone', '', 'quote');
  assert.deepEqual(
    (await usable(caller({ can: ['CreateExpressions'] }), [quote, { ...guarded, botPermissions: ['BanMembers'] }])).list.length,
    1,
  );
  const none = await usable(caller(), [quote, guarded]);
  assert.deepEqual([none.list, none.say], [[], "🔒 This server's rules don't let you use this."]);
  assert.deepEqual(targetsOf(quote), [target('quote add'), target('quote'), target('plugin:quotes')]);
  assert.match(permissionErrorReply({ statusCode: 403, code: 'MISSING_PERMISSIONS' })!, /don't have permission/);
  assert.equal(permissionErrorReply({ statusCode: 403, code: 'CANNOT_SEND_TO_USER' }), null);
  assert.equal(canEmbed({ client: {}, guildId: null, channelId: '1' } as never), true);
  assert.equal(canEmbed({ client: {}, guildId: G, channelId: '1' } as never), null);
});
