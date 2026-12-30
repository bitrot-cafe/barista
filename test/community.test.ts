import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { PermissionString } from '@fluxerjs/core';
import type { CommandContext } from '../src/plugin.js';
import { cardText } from './say.js';

/* What `!community rules` lets someone set, run directly with the options already read. */

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-community-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { commands, plugins } = await import('../src/registry.js');
const { newLoad } = await import('../src/guard.js');
const { loadRules, rulesIn, switchedOff } = await import('../src/rules.js');
const { defineSettings, getSetting } = await import('../src/settings.js');
const { setApplicationOwner, setRoles } = await import('../src/roles.js');
const { communityGroup } = await import('../src/community.js');

const conn = openDb('sqlite::memory:');
await migrate(conn);
setDb(conn);
after(async () => {
  setDb(null);
  await conn.destroy();
});
const [G, OTHER] = ['2000', '3000'];
const [MANAGER, ROOT, MEMBER] = ['15', '16', '11'];
const [ROLE, CHANNEL] = ['501', '601'];
const [THEIR_ROLE, THEIR_CHANNEL, THEIR_THREAD] = ['901', '902', '903'];
setRoles('roles: {}\n');
setApplicationOwner(ROOT);

const load = newLoad('local/emotes', 'emotes');
plugins.push({
  path: load.path,
  source: 'local',
  commands: [],
  load,
  meta: { id: 'emotes', title: 'emotes', version: '1', hasDependencies: false },
});
const command = (name: string, userPermissions: PermissionString[]) =>
  commands.set(name, { name, description: 'x', userPermissions, run: async () => {}, load, origin: load.path });
command('addemote', ['CreateExpressions']);
command('purge', ['ManageMessages', 'BanMembers']);
defineSettings('emotes', { channel: { type: 'id', description: 'x', perGuild: true } });

const named = (id: string, guildId = G) => ({ id, name: `n${id}`, guildId });
const guild = {
  id: G,
  roles: new Map([[ROLE, named(ROLE)]]),
  channels: new Map([[CHANNEL, named(CHANNEL)]]),
  members: { get: () => undefined },
  fetchRoles: async () => [],
  fetchChannels: async () => [],
};
const theirs = {
  id: OTHER,
  roles: new Map([[THEIR_ROLE, named(THEIR_ROLE, OTHER)]]),
  channels: new Map([[THEIR_CHANNEL, named(THEIR_CHANNEL, OTHER)]]),
};
const reachable = [named(CHANNEL), named(THEIR_CHANNEL, OTHER), named(THEIR_THREAD, OTHER)];
const client = {
  guilds: new Map<string, unknown>([
    [G, guild],
    [OTHER, theirs],
  ]),
  channels: { get: () => undefined, resolve: async (id: string) => reachable.find((c) => c.id === id) ?? null },
  users: { resolve: async (id: string) => (id === MEMBER ? { id } : Promise.reject(new Error('Unknown User'))) },
};

/** Run `!community <path>` as someone with `holds` in the whole server; `here`: more, in this channel only. */
async function run(
  path: string,
  options: Record<string, unknown>,
  { user = MANAGER, holds = ['ManageGuild'], here = [] as string[] } = {},
) {
  let found = communityGroup;
  for (const word of path.split(' ')) found = found.subcommands!.find((c) => c.name === word)!;
  const replies: string[] = [];
  const has = (list: string[]) => ({ has: (p: string) => list.includes(p) });
  await found.run!({
    user: { id: user, username: `u${user}` },
    guildId: G,
    channelId: CHANNEL,
    client,
    prefix: '!',
    options,
    guild: async () => guild,
    member: async () => ({ permissions: has(holds), permissionsIn: () => has([...holds, ...here]) }),
    reply: async (r: unknown) => void replies.push(cardText(r)),
  } as unknown as CommandContext);
  return replies.join('\n');
}
beforeEach(async () => {
  for (const t of ['guild_rules', 'guild_plugins_off', 'settings'] as const) await conn.deleteFrom(t).execute();
  await loadRules();
});

test('allow: grants what the target asks for, and only if the setter holds all of it in the whole server', async () => {
  const allow = (target: string, who?: Parameters<typeof run>[2]) => run('rules allow', { principal: ROLE, target }, who);
  assert.match(await allow('addemote'), /^Not set\n.*Create emoji.*you don't have in this whole server/);
  assert.match(await allow('addemote', { here: ['CreateExpressions'] }), /^Not set/, 'a channel’s permission isn’t enough');
  assert.match(await allow('purge', { holds: ['ManageMessages'] }), /^Not set\n.*needs \*\*Ban members\*\*, which/, 'names what’s lacking');
  assert.deepEqual(rulesIn(G), []);

  assert.match(await allow('addemote', { holds: ['CreateExpressions'] }), /^Rule set/);
  assert.deepEqual(rulesIn(G)[0]!.grants, ['CreateExpressions']);
  // The whole plugin asks for more than one of its commands.
  assert.match(await allow('plugin:emotes', { holds: ['CreateExpressions'] }), /^Not set\n.*Manage messages\*\*, \*\*Ban members/);
  assert.match(await allow('plugin:emotes', { user: ROOT, holds: [] }), /^Rule set/);
  assert.deepEqual(rulesIn(G).find((r) => r.target.type === 'plugin')!.grants, ['CreateExpressions', 'ManageMessages', 'BanMembers']);
});

test('deny, everyone and places grant nothing, so they need nothing', async () => {
  assert.match(await run('rules deny', { principal: ROLE, target: 'purge' }), /^Rule set/);
  assert.match(await run('rules allow', { principal: 'everyone', target: 'purge' }), /^Rule set/);
  assert.match(await run('rules allow', { principal: `<#${CHANNEL}>`, target: 'purge' }), /^Rule set/);
  assert.match(await run('rules deny', { principal: MEMBER, target: 'purge' }), /^Rule set/);
  assert.ok(rulesIn(G).every((r) => r.grants.length === 0));
  assert.deepEqual(rulesIn(OTHER), []);
});

test('IDs from another guild are refused, in every form, and nothing is stored', async () => {
  for (const principal of [
    THEIR_ROLE,
    `<@&${THEIR_ROLE}>`,
    `role:${THEIR_ROLE}`,
    THEIR_CHANNEL,
    `<#${THEIR_CHANNEL}>`,
    `<#${THEIR_THREAD}>`,
    THEIR_THREAD,
    OTHER,
  ])
    for (const effect of ['allow', 'deny'])
      assert.match(await run(`rules ${effect}`, { principal, target: 'purge' }, { user: ROOT }), /^Not set\n/, `${effect} ${principal}`);
  assert.deepEqual(rulesIn(G), []);
  for (const value of [THEIR_ROLE, `<#${THEIR_CHANNEL}>`, THEIR_THREAD, OTHER])
    assert.match(await run('config set', { scope: 'emotes', key: 'channel', value }), /isn't in this server/, value);
  assert.equal(getSetting('emotes', 'channel', G), undefined);
  assert.match(await run('config set', { scope: 'emotes', key: 'channel', value: `<#${CHANNEL}>` }), /^Set `emotes\.channel`/);
  assert.equal(getSetting('emotes', 'channel', G), CHANNEL);
});

test('a plugin off: only in the server it was asked in', async () => {
  assert.match(await run('plugins off', { plugin: 'emotes' }), /is off in this server/);
  assert.deepEqual([[...switchedOff(G)], [...switchedOff(OTHER)]], [['emotes'], []]);
  assert.match(await run('plugins off', { plugin: 'nope' }), /^No plugin `nope` here/);
});
