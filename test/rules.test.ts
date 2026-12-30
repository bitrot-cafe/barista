import assert from 'node:assert/strict';
import { cardText } from './say.js';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, type TestContext, test } from 'node:test';
import { Client, Events } from '@fluxerjs/core';
import type { BotCommand } from '../src/registry.js';
import type { Rule } from '../src/rules.js';

// See repos.test.ts: BARISTA_PLUGINS_DIR first, then dynamic imports.
process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-rules-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { handleMessage, resetRefusals } = await import('../src/dispatch.js');
const { commands, plugins, disabledPlugins } = await import('../src/registry.js');
const { eventGuild, guardListeners, newLoad, removeListeners, runAs } = await import('../src/guard.js');
const rules = await import('../src/rules.js');
const jobs = await import('../src/jobs.js');
const repos = await import('../src/repos.js');
const { botApiFor } = await import('../src/api.js');
const { coreSettings } = await import('../src/core-settings.js');
const { defineSettings, getSetting, setSetting, unsetSetting } = await import('../src/settings.js');
const { setApplicationOwner, setRoles } = await import('../src/roles.js');
await import('../src/commands.js');

const G = '2000';
const OTHER = '3000';
const [ALICE, MUTED, EMOTER, BOTH, MANAGER, ROOT] = ['11', '12', '13', '14', '15', '16'];
const [R_MUTED, R_EMOTER, R_BANNER] = ['501', '502', '503'];
const [EMOTES, GENERAL, THREAD, FUN, SECRET] = ['601', '602', '603', '604', '605'];

const conn = openDb(process.env.TEST_DATABASE_URL ?? 'sqlite::memory:');
before(async () => {
  await migrate(conn);
  setDb(conn);
  setRoles('roles:\n  admin:\n    users: ["77"]\n');
  setApplicationOwner(ROOT);
});
after(async () => {
  setDb(null);
  await conn.destroy();
});

// --- A guild ---

const channel = (id: string, name: string, { guildId = G, parentId = null as string | null, kind = 'text' } = {}) => ({
  id,
  name,
  guildId,
  parentId,
  isThread: () => kind === 'thread',
  isCategory: () => kind === 'category',
});
const all = [
  channel(EMOTES, 'emotes', { parentId: FUN }),
  channel(GENERAL, 'general'),
  channel(THREAD, 'a-thread', { parentId: EMOTES, kind: 'thread' }),
  channel(FUN, 'Fun', { kind: 'category' }),
  channel(SECRET, 'elsewhere', { guildId: OTHER }),
];
const role = (id: string, name: string) => [id, { id, name }] as const;
/** Guild-wide permissions, by user; `inChannel`: ones a channel overwrite gives. */
const guildPerms: Record<string, string[]> = { [MANAGER]: ['ManageGuild'] };
const inChannel: Record<string, string[]> = {};
const heldRoles: Record<string, string[]> = { [MUTED]: [R_MUTED], [EMOTER]: [R_EMOTER], [BOTH]: [R_MUTED, R_EMOTER] };
let memberLookups = 0;
const member = (id: string) => ({
  id,
  user: { id, username: `user${id}` },
  roles: { roleIds: heldRoles[id] ?? [] },
  permissions: { has: (p: string) => (guildPerms[id] ?? []).includes(p) },
  permissionsIn: () => ({ has: (p: string) => id === 'bot' || [...(guildPerms[id] ?? []), ...(inChannel[id] ?? [])].includes(p) }),
});
const guild = {
  id: G,
  roles: new Map<string, { id: string; name: string }>([
    role(G, 'everyone'),
    role(R_MUTED, 'Muted'),
    role(R_EMOTER, 'Emoters'),
    role(R_BANNER, 'Game Night'),
    role('504', 'Twin'),
    role('505', 'twin'),
  ]),
  channels: new Map(all.filter((c) => c.guildId === G && !c.isThread()).map((c) => [c.id, c])),
  fetchRoles: async () => [],
  fetchChannels: async () => [],
  members: {
    me: member('bot'),
    get: () => undefined,
    resolve: async (id: string) => {
      memberLookups++;
      return id === '99' ? null : member(id);
    },
  },
};
const other = { id: OTHER, roles: new Map([role('901', 'Theirs')]), channels: new Map() };
const client = {
  user: { id: 'bot' },
  guilds: new Map<string, unknown>([
    [G, guild],
    [OTHER, other],
  ]),
  channels: { get: () => undefined, resolve: async (id: string) => all.find((c) => c.id === id) ?? null },
  users: { resolve: async (id: string) => (id.length === 2 ? { id, username: `user${id}` } : null) },
  on() {},
  off() {},
};
/** Cards, but for the dispatcher's refusals and an unknown `!help` topic. */
const read = (r: unknown) => (typeof r === 'string' && /^(🔒|⏳|No command or plugin called)/u.test(r) ? r : cardText(r));
/** What the bot said to `content` from `author`. */
async function say(content: string, author: string = ALICE, channelId = GENERAL): Promise<string[]> {
  const replies: unknown[] = [];
  const m = {
    content,
    guildId: G,
    channelId,
    client,
    author: { id: author, username: `user${author}`, bot: false },
    attachments: new Map(),
    reply: async (r: unknown) => {
      replies.push(r);
      return { id: 'p', react: async () => {}, edit: async () => {}, removeAllReactions: async () => {} };
    },
    resolveGuild: async () => guild,
  };
  await handleMessage(m as never, 'bot');
  return replies.map(read);
}

// --- Plugins ---

let ran: string[] = [];
/** A running plugin, its commands registered. */
function plugin(id: string, list: Omit<BotCommand, 'run'>[], uses: string[] = [], meta = {}) {
  const load = newLoad(`local/${id}`, id);
  load.ready = true;
  for (const u of uses) load.uses.set(u, plugins.find((p) => p.meta.id === u)!.load);
  const fill = (c: BotCommand, path = c.name): BotCommand => ({
    cooldown: 0,
    ...c,
    origin: `local/${id}`,
    load,
    ...(c.subcommands ? { subcommands: c.subcommands.map((s) => fill(s, `${path} ${s.name}`)) } : { run: async () => void ran.push(path) }),
  });
  const mine = list.map((c) => fill(c as BotCommand));
  for (const c of mine) commands.set(c.name, c);
  plugins.push({
    path: `local/${id}`,
    source: 'local',
    commands: mine,
    load,
    meta: { id, title: id, version: '1.0.0', hasDependencies: false, ...meta },
  } as never);
  return load;
}
const did = async (content: string, author?: string, channelId?: string) => {
  ran = [];
  const said = await say(content, author, channelId);
  return ran.length ? ran.join() : said.length ? said.join('\n') : 'silence';
};
const rule = (effect: Rule['effect'], principal: string, target: string, grants: string[] = []): Rule => {
  const [type, id = ''] = principal.split(':') as [Rule['principal']['type'], string?];
  const [kind, name] = target.startsWith('plugin:') ? (['plugin', target.slice(7)] as const) : (['command', target] as const);
  return { effect, principal: { type, id }, target: { type: kind, name }, grants: grants as Rule['grants'] };
};
const put = async (...list: Rule[]) => {
  for (const r of list) await rules.setRule(G, r, 't');
};

const builtin = new Map(commands);
beforeEach(async () => {
  resetRefusals();
  for (const t of ['guild_rules', 'guild_plugins_off', 'plugin_ids', 'plugins_protected', 'audit_log', 'settings', 'timers'] as const)
    await conn.deleteFrom(t).execute();
  await rules.loadRules();
  plugins.length = 0;
  disabledPlugins.length = 0;
  commands.clear();
  for (const [k, c] of builtin) commands.set(k, c);
  for (const k of Object.keys(inChannel)) delete inChannel[k];
  guildPerms[MANAGER] = ['ManageGuild'];
  delete guildPerms[ALICE];
  plugin('addemote', [{ name: 'addemote', aliases: ['ae'], description: 'x', userPermissions: ['CreateExpressions'] }]);
  plugin('quotes', [
    {
      name: 'quote',
      description: 'x',
      subcommands: [
        { name: 'random', description: 'x' },
        { name: 'add', description: 'x' },
      ],
    },
  ]);
});

test('the worked examples: emotes in one channel; only Emoters; Muted denied, one command opened; allow and deny at one step', async () => {
  guildPerms[ALICE] = ['CreateExpressions'];
  await put(rule('deny', 'everywhere', 'addemote'), rule('allow', `channel:${EMOTES}`, 'addemote'));
  assert.equal(await did('!addemote', ALICE, EMOTES), 'addemote');
  assert.equal(await did('!addemote', ALICE, GENERAL), 'silence');
  assert.equal(await did('!addemote', ALICE, THREAD), 'addemote', 'a thread counts as its channel');
  await rules.clearRules(G, { type: 'command', name: 'addemote' });

  await put(rule('deny', 'everyone', 'addemote'), rule('allow', `role:${R_EMOTER}`, 'addemote', ['CreateExpressions']));
  assert.equal(await did('!addemote', EMOTER), 'addemote', 'without the permission');
  assert.match(await did('!addemote', ALICE), /server's rules don't let you/);
  assert.equal(await did('!addemote', ALICE), 'silence', 'told once a minute');
  await put(rule('deny', `role:${R_MUTED}`, 'addemote'));
  assert.match(await did('!addemote', BOTH), /rules don't let you/, 'deny wins at one step');

  await put(rule('deny', `role:${R_MUTED}`, 'plugin:quotes'));
  assert.match(await did('!quote random', MUTED), /rules don't let you/);
  assert.equal(await did('!quote random', ALICE), 'quote random');
  await put(rule('allow', 'everyone', 'quote random'));
  assert.equal(await did('!quote random', MUTED), 'quote random', 'the command before its plugin');
  assert.match(await did('!quote add', MUTED), /rules don't let you/);
});

test('steps and targets: user before role; subcommand, group, plugin; category, thread, everywhere', async () => {
  await put(rule('deny', `role:${R_MUTED}`, 'quote'), rule('allow', `user:${MUTED}`, 'quote'));
  assert.equal(await did('!quote add', MUTED), 'quote add');
  await put(rule('deny', 'everyone', 'quote add'));
  assert.match(await did('!quote add', MUTED), /rules/, 'the subcommand first');
  assert.equal(await did('!quote random', MUTED), 'quote random');

  await put(rule('deny', `category:${FUN}`, 'plugin:quotes'));
  assert.equal(await did('!quote random', ALICE, EMOTES), 'silence');
  assert.equal(await did('!quote random', ALICE, THREAD), 'silence');
  assert.equal(await did('!quote random', ALICE, GENERAL), 'quote random');
  await put(rule('allow', `channel:${THREAD}`, 'plugin:quotes'));
  assert.equal(await did('!quote random', ALICE, THREAD), 'quote random', 'a thread can be named itself');
});

test('grants: everyone lifts nothing; a role allow lifts what it was made with, not what the command asks for since; root skips rules', async () => {
  await put(rule('allow', 'everyone', 'addemote'));
  assert.match(await did('!addemote', ALICE), /Create emoji/);
  await put(rule('allow', `role:${R_EMOTER}`, 'addemote', ['CreateExpressions']));
  assert.equal(await did('!addemote', EMOTER), 'addemote');
  commands.get('addemote')!.userPermissions = ['CreateExpressions', 'BanMembers'];
  assert.match(await did('!addemote', EMOTER), /You need \*\*Ban members\*\*/);
  await put(rule('deny', 'everyone', 'addemote'), rule('deny', 'everywhere', 'addemote'), rule('deny', `user:${ROOT}`, 'addemote'));
  assert.equal(await did('!addemote', ROOT), 'addemote');
});

test('bot-role commands and !community are out of reach; no rules: no member lookup', async () => {
  plugin('tools', [{ name: 'fix', description: 'x', requiredRole: 'admin' }]);
  await put(rule('deny', 'everyone', 'fix'), rule('deny', 'everyone', 'plugin:tools'), rule('deny', 'everyone', 'community'));
  await rules.switchPlugin(G, 'tools', false, 't');
  assert.equal(await did('!fix', '77'), 'fix');
  assert.match(await did('!community plugins', MANAGER), /Plugins in this server/);
  assert.match(await did('!community plugins', ALICE), /Manage community/);
  memberLookups = 0;
  await did('!quote random', ALICE);
  assert.equal(memberLookups, 0);
});

test('off: silent for everyone, root too; help and bare groups follow; on again', async () => {
  assert.match(await did('!community plugins off quotes', MANAGER), /`quotes` is off in this server/);
  assert.equal(await did('!quote random', ALICE), 'silence');
  assert.equal(await did('!quote', ALICE), 'silence');
  assert.equal(await did('!quote random', ROOT), 'silence');
  assert.doesNotMatch(await did('!help', ROOT), /quote/);
  assert.doesNotMatch(await did('!help quote', ROOT), /From/);
  assert.match(await did('!community plugins off quotes', MANAGER), /already off/);
  assert.match(await did('!server plugins on quotes', MANAGER), /on again/);
  assert.equal(await did('!quote random', ALICE), 'quote random');
  await put(rule('deny', 'everyone', 'quote add'));
  const group = await did('!quote', ALICE);
  assert.match(group, /quote random/);
  assert.doesNotMatch(group, /quote add/);
  assert.doesNotMatch(await did('!help quotes', ALICE), /quote add/);
  await put(rule('deny', 'everywhere', 'quote random'), rule('deny', 'everywhere', 'quote add'));
  assert.equal(await did('!quote', ALICE), 'silence');
  const entries = await conn.selectFrom('audit_log').select(['action', 'guild_id', 'target']).execute();
  assert.deepEqual(entries.map((e) => `${e.action} ${e.guild_id} ${e.target}`).sort(), [
    `community.plugin.off ${G} quotes`,
    `community.plugin.on ${G} quotes`,
  ]);
});

test('!help looks the member up once, however many commands have rules', async () => {
  await put(
    rule('deny', `role:${R_MUTED}`, 'quote'),
    rule('deny', `role:${R_MUTED}`, 'addemote'),
    rule('deny', `category:${FUN}`, 'quote'),
  );
  memberLookups = 0;
  await did('!help', ALICE);
  assert.equal(memberLookups, 1);
});

test('off through what it requires, at two levels; back with it, unless off itself', async () => {
  const bank = plugin('bank', []);
  const shop = plugin('shop', [{ name: 'buy', description: 'x' }], ['bank']);
  const mall = plugin('mall', [{ name: 'browse', description: 'x' }], ['shop']);
  const api = botApiFor('local/mall', 'mall', mall);
  assert.equal(api.isEnabledIn(G), true);
  assert.match(await did('!community plugins off bank', MANAGER), /Off with it, since they need it: `shop`, `mall`/);
  assert.equal(api.isEnabledIn(G), false);
  assert.equal(api.isEnabledIn(OTHER), true);
  assert.equal(api.isEnabledIn(null), true);
  assert.equal(await did('!buy'), 'silence');
  assert.match(await did('!community plugins', MANAGER), /shop.*off, because it needs `bank`/);
  assert.match(await did('!community plugins on shop', MANAGER), /^`shop` is off here\nIt needs `bank`/);
  await did('!community plugins off mall', MANAGER);
  const back = await did('!community plugins on bank', MANAGER);
  assert.match(back, /On again with it: `shop`\./);
  assert.match(back, /`mall` stays off/);
  assert.deepEqual(
    [bank, shop, mall].map((l) => rules.offIn(l, G)),
    [false, false, true],
  );
});

test('protected: only root switches it, or what it needs; its settings here are root’s too; rules on it are fine', async () => {
  plugin('dir', []);
  plugin('sync', [{ name: 'whois', description: 'x' }], ['dir'], {});
  defineSettings('sync', { channel: { type: 'id', description: 'x', perGuild: true } });
  await repos.setProtected('sync', 'root');
  assert.match(await did('!community plugins off sync', MANAGER), /`sync` is protected: only bot root/);
  assert.match(await did('!community plugins off dir', MANAGER), /`sync` is protected: only bot root/);
  assert.match(await did(`!community config set sync channel ${GENERAL}`, MANAGER), /protected/);
  assert.match(await did('!community rules deny everyone plugin:sync', MANAGER), /^Rule set\ndeny everyone/);
  assert.match(await did('!community plugins off sync', ROOT), /is off/);
  assert.match(await did('!community plugins on sync', MANAGER), /protected/);
});

test('allow: refused without the permission guild-wide, a channel one included; root may; then it works', async () => {
  const allow = '!community rules allow @Emoters addemote';
  assert.match(await did(allow, MANAGER), /^Not set\nSay what `@Emoters` is/);
  const good = '!community rules allow role:emoters !ae';
  assert.match(await did(good, MANAGER), /Create emoji.*you don't have/);
  inChannel[MANAGER] = ['CreateExpressions'];
  assert.match(await did(good, MANAGER), /Create emoji.*you don't have/);
  assert.match(await did(good, ROOT), /^Rule set\nallow `@Emoters` `addemote`\nThey don't need \*\*Create emoji/);
  assert.equal(await did('!addemote', EMOTER), 'addemote');
  guildPerms[MANAGER] = ['ManageGuild', 'CreateExpressions'];
  assert.match(await did(`!community rules allow <@&${R_BANNER}> plugin:addemote`, MANAGER), /^Rule set/);
  assert.match(await did('!community rules deny role:emoters addemote', MANAGER), /It was allow/);
  assert.equal(rules.rulesIn(G).length, 2);
});

test('principals: every form, this guild’s only; targets: groups, unknown ones, bot-role commands', async () => {
  const deny = async (who: string, target = 'quote') => did(`!community rules deny ${who} ${target}`, MANAGER);
  assert.match(await deny('@everyone'), /^Rule set\ndeny everyone `quote`/);
  assert.match(await deny(G), /^Rule set\ndeny everyone/, 'the everyone role’s ID');
  assert.match(await deny('everywhere'), /^Rule set\ndeny everywhere/);
  assert.match(await deny('"role:Game Night"'), /`@Game Night`/);
  assert.match(await deny(R_MUTED), /`@Muted`/);
  assert.match(await deny(`<#${GENERAL}>`), /`#general`/);
  assert.match(await deny('channel:emotes'), /`#emotes`/);
  assert.match(await deny('category:fun'), /`category Fun`/);
  assert.match(await deny(THREAD), /^Rule set/);
  assert.match(await deny(`<@${ALICE}>`), /^Rule set\ndeny `11`/);
  assert.match(await deny('role:twin'), /matches 2: .*504.*505/);
  assert.match(await deny('901'), /Nothing in this server/, 'another guild’s role');
  assert.match(await deny(`<#${SECRET}>`), /No channel/);
  assert.match(await deny(SECRET), /Nothing in this server/);
  assert.match(await deny('general'), /Say what/);
  assert.match(await deny('everyone', 'plugin:quotes'), /goes before this one/);
  assert.match(await deny('everyone', 'quotes'), /No command `quotes`; for the whole plugin, `plugin:quotes`/);
  assert.match(await deny('everyone', 'quote nope'), /No command/);
  assert.match(await deny('everyone', 'admin config'), /Bot roles decide/);
  assert.match(await deny('everyone', 'community'), /Bot roles decide/);
  const list = await did('!community rules', MANAGER);
  assert.match(list, /deny <@&501>/);
  assert.match(list, /\*\*plugin:quotes\*\*/);
});

test('clear; inactive rules are listed and can still be cleared; the limit', async () => {
  await put(rule('deny', 'role:777', 'quote'), rule('deny', 'everyone', 'gone cmd'), rule('deny', 'everyone', 'quote'));
  const list = await did('!community rules', MANAGER);
  assert.match(list, /that role is gone/);
  assert.match(list, /gone cmd\*\* · inactive/);
  assert.match(await did('!community rules clear 777 quote', MANAGER), /^Rule removed\n/);
  assert.match(await did('!community rules clear everyone gone cmd', MANAGER), /^Rule removed\n/);
  assert.match(await did('!community rules clear everywhere quote', MANAGER), /no such rule/);
  assert.equal(rules.rulesIn(G).length, 1);
  for (let i = 1; i < rules.MAX_RULES; i++) await put(rule('deny', `user:${1000 + i}`, 'quote'));
  await assert.rejects(put(rule('deny', 'user:5', 'quote')), /200 rules/);
  assert.match(await did('!community rules allow everyone quote', MANAGER), /^Rule set/, 'replacing one is fine');
});

test('check says what decides', async () => {
  const check = (who: string, target: string, where = GENERAL) => did(`!community rules check <@${who}> <#${where}> ${target}`, MANAGER);
  assert.match(await check(ALICE, 'quote add'), /✅.*\nAllowed: no rule decides it/);
  await put(rule('deny', `role:${R_MUTED}`, 'plugin:quotes'), rule('deny', `channel:${EMOTES}`, 'quote'));
  assert.match(await check(MUTED, 'quote add'), /⛔.*\nNot allowed: by the rule: deny `@Muted` `plugin:quotes`/);
  assert.match(await check(ALICE, 'quote add', EMOTES), /kept out of there by the rule: deny `#emotes` `quote`/);
  assert.match(await check(ROOT, 'quote add', EMOTES), /bot root/);
  assert.match(await check(ALICE, 'addemote'), /You need \*\*Create emoji/);
  await put(rule('allow', `role:${R_EMOTER}`, 'addemote', []));
  assert.match(await check(EMOTER, 'addemote'), /doesn't cover \*\*Create emoji/);
  await rules.switchPlugin(G, 'quotes', false, 't');
  assert.match(await check(ALICE, 'quote add'), /`quotes` is off in this server/);
  assert.match(await check('99', 'quote add'), /^Couldn't find a member/);
});

test('config: this server only; another server’s channel or role, a lower cooldown and bot-wide keys are refused', async () => {
  plugin('daily', []);
  defineSettings('daily', {
    channel: { type: 'id', description: 'x', perGuild: true },
    wide: { type: 'string', description: 'x' },
    locked: { type: 'string', description: 'x', perGuild: true, rootOnly: true },
  });
  const set = (text: string, by = MANAGER) => did(`!community config set ${text}`, by);
  assert.match(await set(`daily channel <#${EMOTES}>`), /^Set `daily\.channel` in this server\n/);
  assert.equal(getSetting('daily', 'channel', G), EMOTES);
  assert.equal(getSetting('daily', 'channel'), undefined);
  for (const id of [SECRET, OTHER, '901']) assert.match(await set(`daily channel ${id}`), /isn't in this server/, id);
  assert.match(await set('daily wide x'), /isn't a setting a server can change/);
  assert.match(await set('daily locked x'), /bot root/);
  assert.match(await set('core status x'), /isn't a setting a server/);
  assert.match(await set('core timezone Europe/Berlin'), /^Set `core\.timezone`/);
  assert.equal(coreSettings.timezone(G), 'Europe/Berlin');
  assert.match(await set('core cooldown 2'), /can't be shorter than the bot's, 5 seconds/);
  assert.match(await set('core cooldown 20'), /^Set `core\.cooldown`/);
  assert.equal(coreSettings.cooldown(G), 20);
  await setSetting('core', 'cooldown', '30', 't');
  assert.equal(coreSettings.cooldown(G), 30, 'raised bot-wide since');
  await unsetSetting('core', 'cooldown');
  await unsetSetting('daily', 'channel', G);
  await setSetting('daily', 'channel', SECRET, 't');
  const list = await did('!community config daily', MANAGER);
  assert.match(list, /set by the bot's admins/);
  assert.ok(!list.includes(SECRET), 'a bot-wide ID isn’t shown');
  assert.match(await did('!community config unset core timezone', MANAGER), /`UTC` · default/);
  await did('!community config unset core cooldown', MANAGER);
});

test('an id change takes the switch and the rules along, merged strictly; memory reads back the same', async () => {
  await rules.switchPlugin(G, 'quotes', false, 't');
  await put(
    rule('allow', 'role:1', 'plugin:quotes', ['BanMembers', 'KickMembers']),
    rule('allow', 'role:1', 'plugin:lines', ['KickMembers']),
    rule('allow', 'role:2', 'plugin:quotes', ['BanMembers']),
    rule('deny', 'role:2', 'plugin:lines'),
    rule('deny', 'everyone', 'plugin:quotes'),
    rule('deny', 'everyone', 'quote'),
  );
  assert.deepEqual(rules.countsFor('quotes'), { off: 1, rules: 3 });
  const { load } = plugins.find((p) => p.meta.id === 'quotes')!;
  await rules.moveRules({ from: 'quotes', to: 'lines', by: 't', load }, (c) => repos.setPluginId('local/quotes', 'lines', 't', c));
  const now = () => ({
    off: [...rules.switchedOff(G)],
    rules: rules
      .rulesIn(G)
      .map((r) => `${r.effect} ${r.principal.type}:${r.principal.id} ${r.target.name} ${r.grants.join()}`)
      .sort(),
  });
  const expected = {
    off: ['lines'],
    rules: ['allow role:1 lines KickMembers', 'deny everyone: lines ', 'deny everyone: quote ', 'deny role:2 lines '],
  };
  assert.deepEqual(now(), expected);
  await rules.loadRules();
  assert.deepEqual(now(), expected);
  assert.equal((await repos.pluginIds()).get('local/quotes'), 'lines');
  assert.equal(await did('!quote random', ROOT), 'silence', 'the load still running is off under its new id');
  // The id can't be stored: nothing moves.
  await assert.rejects(
    rules.moveRules({ from: 'lines', to: 'x', by: 't', load }, async () => Promise.reject(new Error('no'))),
    /no/,
  );
  assert.equal(load.id, 'lines');
  assert.deepEqual(now(), expected);
});

test('a rule with unreadable grants still loads, lifting nothing; the others are untouched', async () => {
  await put(rule('allow', 'role:1', 'plugin:quotes', ['KickMembers']), rule('allow', 'role:2', 'plugin:quotes', ['BanMembers']));
  const grants = () => Object.fromEntries(rules.rulesIn(G).map((r) => [r.principal.id, r.grants]));
  for (const bad of ['{"half', 'null', '[1]']) {
    await conn.updateTable('guild_rules').set({ grants: bad }).where('principal_id', '=', '1').execute();
    await rules.loadRules();
    assert.deepEqual(grants(), { 1: [], 2: ['BanMembers'] }, bad);
  }
});

// --- Events ---

test('which guild an event is from, by payload', () => {
  const cases: [string, unknown[], string | null][] = [
    [Events.MessageCreate, [{ guildId: G }], G],
    [Events.MessageCreate, [{ guildId: null, guild: null }], null],
    [Events.MessageUpdate, [null, { guildId: G }], G],
    [Events.MessageReactionAdd, [{ messageId: '1', reaction: { guildId: G } }], G],
    [Events.MessageReactionAddMany, [{ messageId: '1', guildId: G, reactions: [] }], G],
    [Events.GuildMemberAdd, [{ guild: { id: G } }], G],
    [Events.GuildMemberUpdate, [null, { guild: { id: G } }], G],
    [Events.GuildMemberRemove, [{ guildId: G }], G],
    [Events.GuildBanAdd, [{ guildId: G }], G],
    [Events.GuildUpdate, [{ id: G }, { id: G }], G],
    [Events.GuildRoleDelete, [null, G, '5'], G],
    [Events.VoiceStateUpdate, [{ guild_id: G }], G],
    [Events.ChannelUpdate, [{ guildId: G }, { guildId: G }], G],
    [Events.UserUpdate, [{ id: ALICE }], null],
    [Events.Debug, ['text'], null],
    [
      Events.MessageCreate,
      [
        {
          get guildId() {
            throw new Error('x');
          },
        },
      ],
      null,
    ],
  ];
  for (const [event, args, expected] of cases) assert.equal(eventGuild(event, args), expected, event);
});

test('events from an off guild are dropped; the bot joining and leaving isn’t; `once` isn’t used up', async () => {
  const c = new Client();
  guardListeners(c);
  const load = plugins.find((p) => p.meta.id === 'quotes')!.load;
  const seen: string[] = [];
  const see = (what: string) => (p: unknown) => void seen.push(`${what} ${(p as { guildId?: string; id?: string }).guildId ?? 'x'}`);
  const removable = see('removed');
  const abort = new AbortController();
  let awaited: Promise<unknown[]> | undefined;
  let cancelled: Promise<unknown> | undefined;
  runAs(load, () => {
    c.on(Events.MessageCreate, see('on'));
    c.once(Events.MessageCreate, see('once'));
    c.prependOnceListener(Events.MessageCreate, see('first'));
    c.once(Events.MessageCreate, removable);
    c.off(Events.MessageCreate, removable);
    c.on(Events.GuildDelete, see('left'));
    c.once(Events.MessageDelete, () => {
      seen.push('nested');
      c.emit(Events.MessageDelete, { guildId: OTHER } as never);
    });
    awaited = once(c, Events.TypingStart);
    cancelled = once(c, Events.InviteDelete, { signal: abort.signal }).catch((e) => (e as Error).name);
  });
  await rules.switchPlugin(G, 'quotes', false, 't');
  c.emit(Events.MessageCreate, { guildId: G } as never);
  c.emit(Events.TypingStart, { guildId: G } as never);
  assert.deepEqual(seen, []);
  c.emit(Events.GuildDelete, { id: G } as never);
  c.emit(Events.MessageCreate, { guildId: OTHER } as never);
  c.emit(Events.MessageCreate, { guildId: OTHER } as never);
  c.emit(Events.MessageDelete, { guildId: OTHER } as never);
  assert.deepEqual(seen, ['left x', `first ${OTHER}`, `on ${OTHER}`, `once ${OTHER}`, `on ${OTHER}`, 'nested']);
  c.emit(Events.TypingStart, { guildId: OTHER, n: 1 } as never);
  assert.deepEqual(await awaited, [{ guildId: OTHER, n: 1 }]);
  abort.abort();
  assert.equal(await cancelled, 'AbortError');
  assert.equal(c.listenerCount(Events.InviteDelete), 0);
  assert.equal(c.listenerCount(Events.TypingStart), 0);
  runAs(load, () => void c.once(Events.MessageCreate, see('late')));
  removeListeners(load);
  assert.equal(c.listenerCount(Events.MessageCreate), 0, 'a stop takes a waiting once off');
});

test('switched off during a question (typed options): dropped silently', async () => {
  const load = plugins.find((p) => p.meta.id === 'quotes')!.load;
  commands.set('ask', {
    name: 'ask',
    description: 'x',
    cooldown: 0,
    load,
    origin: load.path,
    options: [{ name: 'who', type: 'user' }],
    run: async () => void ran.push('ask'),
  });
  const { resolve } = client.users;
  client.users.resolve = async (id) => {
    await rules.switchPlugin(G, 'quotes', false, 't');
    return resolve(id);
  };
  try {
    assert.equal(await did('!ask 11'), 'silence');
  } finally {
    client.users.resolve = resolve;
  }
});

// --- Jobs ---

test('jobs of an off guild wait without spinning the timer, others run; on again: they run, or are too late', async (t: TestContext) => {
  jobs.resetJobs();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  t.mock.method(console, 'log', () => {});
  const settle = async () => {
    const until = performance.now() + (process.env.TEST_DATABASE_URL ? 60 : 5);
    for (let i = 0; i < 30 || performance.now() < until; i++) await new Promise((r) => setImmediate(r));
  };
  t.after(async () => {
    jobs.resetJobs();
    await settle();
  });
  const load = plugins.find((p) => p.meta.id === 'quotes')!.load;
  const done: string[] = [];
  jobs.attachJobs('quotes', load.path, load, { tell: async (job) => void done.push(job.key) });
  jobs.jobsReady('quotes', {} as Client);
  jobs.startJobs({} as Client);
  const mine = jobs.jobsFor('quotes', load.path);
  const base = { in: 10_000, ifInterrupted: 'rerun' as const };
  await mine.schedule('tell', { ...base, key: 'late', guildId: G, maxLate: 1000 });
  await mine.schedule('tell', { ...base, key: 'kept', guildId: G, maxLate: Number.POSITIVE_INFINITY });
  await mine.schedule('tell', { ...base, key: 'other', guildId: OTHER, maxLate: 1000 });
  await mine.schedule('tell', { ...base, key: 'global', maxLate: 1000 });
  await rules.switchPlugin(G, 'quotes', false, 't');
  const timers = t.mock.method(globalThis, 'setTimeout');
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(done.sort(), ['global', 'other']);
  const armed = timers.mock.callCount();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(timers.mock.callCount(), armed, 'nothing armed for what can’t run');
  assert.deepEqual(
    jobs.jobsOf('quotes').map((j) => [j.key, j.held]),
    [
      ['late', true],
      ['kept', true],
    ],
  );
  await did('!community plugins on quotes', MANAGER);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(done.sort(), ['global', 'kept', 'other']);
  assert.equal(jobs.jobsOf('quotes').length, 0, 'the late one was skipped');
});
