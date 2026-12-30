import { type Client, EmbedBuilder, type Guild, type GuildMember, type PermissionString } from '@fluxerjs/core';
import { who } from './admin-util.js';
import { audit } from './audit.js';
import { card, type Card, type Line, sentence } from './card.js';
import { isId } from './checks.js';
import { confirm } from './confirm.js';
import { coreSettings } from './core-settings.js';
import { rearmJobs } from './jobs.js';
import { createLogger } from './logger.js';
import { checkRootOnly, dependentsRefusal, protectionRefusal } from './operate.js';
import { inGuild } from './options.js';
import { chunk, paginate } from './paginate.js';
import { checkAccess, everyday, permissionLabel, targetsOf } from './permissions.js';
import type { Command, CommandContext } from './plugin.js';
import { type BotCommand, commands, disabledPlugins, leaves, type LoadedPlugin, type Module, plugins, resolveCommand } from './registry.js';
import { dependentsOf } from './requires.js';
import { hasRole } from './roles.js';
import {
  clearRules,
  EVERYONE,
  EVERYWHERE,
  offBecause,
  offIn,
  type Principal,
  type Rule,
  rulesIn,
  samePrincipal,
  sameTarget,
  setRule,
  switchedOff,
  switchPlugin,
  type Target,
} from './rules.js';
import { definitionsOf, describeScope, resolve, scopes, setSetting, type SettingDef, unsetSetting } from './settings.js';
import { clip, code, plain } from './text.js';

/*
 * !community (alias !server): what the people who run a guild (Manage community, or bot root) decide for it.
 * Which plugins are on, who may use an everyday command and where, and the guild's own settings. The rules
 * themselves are in rules.ts, and applied in permissions.ts, guard.ts and jobs.ts.
 *
 * Results name roles and users as code; only the rules list mentions them. The client sets no allowedMentions, so
 * a mention outside an embed would ping.
 */

const log = createLogger('community');

/** Recorded in the audit log with the guild. Info, not a notice: it's the guild's business, not the log channel's. */
async function record(ctx: CommandContext, action: string, target: string, details?: Record<string, unknown>) {
  log.info(`${action} ${target} in guild ${ctx.guildId} by ${who(ctx)}`, details);
  await audit('community', { action, actor: ctx.user, guildId: ctx.guildId, target, details });
}

/** A refusal: what didn't happen, and why. */
const refusal = (what: string, why: string) => card('bad', [what, sentence(why)]);

async function guildOf(ctx: CommandContext): Promise<Guild> {
  const guild = await ctx.guild();
  if (!guild) throw new Error(`Couldn't load guild ${ctx.guildId}`);
  return guild;
}

const ids = (list: string[]) => list.map((id) => code(id)).join(', ');

// --- Plugins ---

/** An enabled plugin by id, running or not. Nothing else that's installed is named: that's root's business. */
function pluginById(id: string): { id: string; running?: LoadedPlugin } | null {
  const running = plugins.find((p) => p.meta.id === id);
  if (running) return { id, running };
  return disabledPlugins.some((p) => p.meta?.id === id) ? { id } : null;
}

/** How a plugin is in this guild: on, off by its own switch, or off for another's. */
function stateIn(p: LoadedPlugin, guildId: string) {
  const because = offBecause(p.load, guildId);
  if (!because.length) return '🟢 on';
  const others = because.filter((id) => id !== p.load.id);
  if (because.includes(p.load.id)) return `⚫ off${others.length ? ` (and it needs ${ids(others)}, off too)` : ''}`;
  return `⚫ off, because it needs ${ids(others)}`;
}

const flip = (on: boolean): Command => ({
  name: on ? 'on' : 'off',
  description: on
    ? 'Switch a plugin back on in this server.'
    : 'Switch a plugin off in this server: its commands stop answering and it no longer sees what happens here.',
  options: [{ name: 'plugin', type: 'string', description: 'The plugin, by its id' }],
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    const id = (ctx.options.plugin as string).toLowerCase();
    const found = pluginById(id) ?? (switchedOff(guildId).has(id) ? { id } : null);
    if (!found) return ctx.reply(card('bad', [`No plugin ${code(id)} here`, `\`${ctx.prefix}community plugins\` lists them.`]));
    const { running } = found as { running?: LoadedPlugin };
    // Root protected it so that it keeps running: also in each server. The same for what it needs, as far as that's
    // running: a protected plugin waiting for one that isn't has nothing running here to protect.
    const refused =
      (await protectionRefusal(ctx.user, id, 'switch it on or off')) ??
      (running ? await dependentsRefusal(ctx.user, running.path, 'switch on or off what it needs') : null);
    if (refused) return ctx.reply(refusal(`Can't switch ${code(id)} ${on ? 'on' : 'off'}`, refused));

    const users = running ? dependentsOf(running.path) : [];
    const before = new Set(users.filter((p) => offIn(p.load, guildId)));
    if (!(await switchPlugin(guildId, id, on, who(ctx)))) {
      const because = on && running ? offBecause(running.load, guildId) : [];
      if (because.length) return ctx.reply(card('bad', [`${code(id)} is off here`, `It needs ${ids(because)}: switch that on.`]));
      return ctx.reply(card('plain', `${code(id)} is already ${on ? 'on' : 'off'} here.`));
    }
    if (on) rearmJobs(); // its jobs for this guild waited
    await record(ctx, `community.plugin.${on ? 'on' : 'off'}`, id);

    const lines: Line[] = [];
    const still = on && running ? offBecause(running.load, guildId) : [];
    lines.push(
      ...(still.length
        ? [`${code(id)} isn't switched off anymore, but stays off here`, `It needs ${ids(still)}, which is off.`]
        : [`${code(id)} is ${on ? 'on again' : 'off'} in this server`]),
    );
    const changed = users.filter((p) => before.has(p) !== offIn(p.load, guildId)).map((p) => p.load.id);
    if (changed.length) lines.push('', on ? `On again with it: ${ids(changed)}.` : `Off with it, since they need it: ${ids(changed)}.`);
    if (on) for (const p of users) if (offIn(p.load, guildId)) lines.push(`${code(p.load.id)} stays off: ${stateIn(p, guildId).slice(3)}.`);
    return ctx.reply(card(still.length ? 'bad' : 'ok', lines));
  },
});

const pluginsCmd: Command = {
  name: 'plugins',
  description: 'The plugins in this server, on or off.',
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    const lines = [...plugins]
      .sort((a, b) => a.meta.id.localeCompare(b.meta.id))
      .map((p) => `**${p.meta.id}**${p.meta.title === p.meta.id ? '' : ` (${plain(p.meta.title, 100)})`} · ${stateIn(p, guildId)}`);
    // Not running now, but this server decided something about them.
    const named = new Set([
      ...switchedOff(guildId),
      ...rulesIn(guildId).flatMap((r) => (r.target.type === 'plugin' ? [r.target.name] : [])),
    ]);
    for (const id of [...named].sort())
      if (!plugins.some((p) => p.meta.id === id))
        lines.push(`**${id}** · ${switchedOff(guildId).has(id) ? '⚫ off, and ' : ''}not running now`);
    if (!lines.length) return ctx.reply(card('plain', 'No plugins are running.'));
    const pages = chunk(lines, 20);
    return paginate(ctx, pages.length, (page) =>
      new EmbedBuilder()
        .setTitle('Plugins in this server')
        .setDescription(pages[page]!.join('\n'))
        .setFooter({
          text: `${ctx.prefix}community plugins off <plugin>${pages.length > 1 ? ` · page ${page + 1}/${pages.length}` : ''}`,
        }),
    );
  },
  subcommands: [flip(false), flip(true)],
};

// --- Rules: reading what was typed ---

const targetText = (t: Target) => (t.type === 'plugin' ? `plugin:${t.name}` : t.name);

/** The commands a target covers, now: the everyday ones. */
function covered(target: Target): BotCommand[] {
  const all = [...commands.values()].flatMap(leaves).filter(everyday);
  return target.type === 'plugin'
    ? all.filter((c) => c.load?.id === target.name)
    : all.filter((c) => c.name === target.name || c.name.startsWith(`${target.name} `));
}

/** The target typed, or why it isn't one. A gone command or plugin is fine if this server has rules about it. */
function readTarget(text: string, guildId: string, prefix: string): Target | string {
  const words = text.trim().toLowerCase().split(/\s+/);
  const bare = words[0]!.slice(prefix.length);
  // `!quote add`, as people type it (unless it's a command as it stands: a prefix can be a letter).
  if (bare && words[0]!.startsWith(prefix.toLowerCase()) && !resolveCommand(words[0]!, [])) words[0] = bare;
  const typed = words.join(' ');
  const known = (t: Target) => rulesIn(guildId).some((r) => sameTarget(r.target, t));
  if (typed.startsWith('plugin:')) {
    const target: Target = { type: 'plugin', name: typed.slice('plugin:'.length).trim() };
    if (pluginById(target.name) || known(target)) return target;
    return `no plugin ${code(target.name)} here (\`${prefix}community plugins\` lists them)`;
  }
  const found = words[0] ? resolveCommand(words[0], words.slice(1)) : null;
  if (!found || found.args.length) {
    const target: Target = { type: 'command', name: typed };
    if (known(target)) return target;
    const hint = pluginById(typed) ? `; for the whole plugin, \`plugin:${typed}\`` : '';
    return `no command ${code(typed)}${hint}`;
  }
  const target: Target = { type: 'command', name: found.command.name };
  if (!covered(target).length) return `bot roles decide who uses ${code(target.name)}, not server rules`;
  return target;
}

type Named = { id: string; name: string | null };
const isCategory = (c: unknown) => (c as { isCategory?: () => boolean }).isCategory?.() ?? false;

/** The one principal `text` names in this guild, or why there isn't one. */
async function readPrincipal(ctx: CommandContext, text: string): Promise<Principal | string> {
  const guild = await guildOf(ctx);
  const typed = text.trim();
  if (/^@?everyone$/i.test(typed)) return EVERYONE;
  if (/^everywhere$/i.test(typed)) return EVERYWHERE;

  const roles = (wanted: (r: Named) => boolean) => inGuild<Named>([...guild.roles.values()], () => guild.fetchRoles(), wanted);
  const channels = (wanted: (c: Named) => boolean) =>
    inGuild<Named>([...guild.channels.values()] as Named[], () => guild.fetchChannels() as Promise<Named[]>, wanted);
  const asRole = (r: Named): Principal => (r.id === guild.id ? EVERYONE : { type: 'role', id: r.id });
  const asChannel = (c: Named): Principal => ({ type: isCategory(c) ? 'category' : 'channel', id: c.id });
  const one = (found: Named[], what: string, make: (item: Named) => Principal): Principal | string => {
    if (found.length === 1) return make(found[0]!);
    if (!found.length) return `no ${what} ${code(typed, 100)} in this server`;
    return `${code(typed, 100)} matches ${found.length}: ${found
      .slice(0, 5)
      .map((f) => `${code(f.name ?? '?', 60)} (${f.id})`)
      .join(', ')}. Use its ID`;
  };

  const mention = /^<(@&|@!?|#)(\d+)>$/.exec(typed);
  const id = mention?.[2] ?? (isId(typed) ? typed : null);
  if (id) {
    const kind = mention?.[1];
    const byId = (x: Named) => x.id === id;
    if (kind === '@&') return one(await roles(byId), 'role', asRole);
    if (!kind || kind === '#') {
      if (!kind) {
        const [role] = await roles(byId);
        if (role) return asRole(role);
      }
      const [channel] = await channels(byId);
      // A thread isn't among the guild's channels: looked up by itself, and only taken if it's from here.
      const found = channel ?? (await ctx.client.channels.resolve(id).catch(() => null));
      if (found && (channel || (found as { guildId?: string | null }).guildId === guild.id)) return asChannel(found as Named);
      if (kind) return `no channel ${code(typed)} in this server`;
    }
    // Not necessarily a member: someone who left can be denied.
    const user = await ctx.client.users.resolve(id).catch(() => null);
    return user ? { type: 'user', id } : `nothing in this server has the ID ${code(id)}`;
  }

  const named = /^(role|channel|category):(.+)$/is.exec(typed);
  if (!named)
    return `say what ${code(typed, 100)} is: a mention, an ID, \`everyone\`, \`everywhere\`, or a name as \`role:Name\`, \`channel:name\` or \`category:Name\` (in quotes if it has spaces)`;
  const kind = named[1]!.toLowerCase();
  const name = named[2]!.trim().replace(/^[@#]/, '').toLowerCase();
  const matches = (x: Named) => x.id === name || x.name?.toLowerCase() === name;
  if (kind === 'role') return one(await roles(matches), 'role', asRole);
  return one(await channels((c) => matches(c) && isCategory(c) === (kind === 'category')), kind, asChannel);
}

// --- Rules: showing them ---

/** Names of what a rule's principal is, and whether it's gone from the guild. */
async function naming(ctx: CommandContext, list: Rule[]) {
  const guild = await guildOf(ctx);
  const has = (type: string) => list.some((r) => r.principal.type === type);
  const roles = new Map<string, Named>([...guild.roles.values()].map((r) => [r.id, r]));
  const channels = new Map<string, Named>(([...guild.channels.values()] as Named[]).map((c) => [c.id, c]));
  const lacks = (type: string, map: Map<string, Named>) => list.some((r) => r.principal.type === type && !map.has(r.principal.id));
  if (has('role') && lacks('role', roles)) for (const r of await guild.fetchRoles().catch(() => [])) roles.set(r.id, r);
  if (lacks('channel', channels) || lacks('category', channels)) {
    for (const c of (await guild.fetchChannels().catch(() => [])) as Named[]) channels.set(c.id, c);
    for (const r of list) {
      if (r.principal.type !== 'channel' || channels.has(r.principal.id)) continue;
      const thread = (await ctx.client.channels.resolve(r.principal.id).catch(() => null)) as (Named & { guildId?: string }) | null;
      if (thread?.guildId === guild.id) channels.set(thread.id, thread);
    }
  }
  /** `mention`: for embeds. */
  const text = (p: Principal, mention = false): string => {
    if (p.type === 'everyone' || p.type === 'everywhere') return p.type;
    if (p.type === 'user') return mention ? `<@${p.id}>` : code(guild.members.get(p.id)?.user.username ?? p.id);
    const named = (p.type === 'role' ? roles : channels).get(p.id);
    if (!named) return `${p.type} ${code(p.id)}`;
    if (mention && p.type !== 'category') return p.type === 'role' ? `<@&${p.id}>` : `<#${p.id}>`;
    const sign = { role: '@', channel: '#', category: 'category ' }[p.type];
    return code(`${sign}${named.name ?? p.id}`, 100);
  };
  const gone = (p: Principal) =>
    (p.type === 'role' && !roles.has(p.id)) || ((p.type === 'channel' || p.type === 'category') && !channels.has(p.id));
  return { text, gone };
}
type Naming = Awaited<ReturnType<typeof naming>>;

const ruleText = (r: Rule, names: Naming, mention = false) =>
  `${r.effect} ${names.text(r.principal, mention)} ${code(targetText(r.target), 100)}`;
const labels = (perms: Iterable<PermissionString>) => [...perms].map((p) => `**${permissionLabel(p)}**`).join(', ');

/** The permissions the target's commands ask for that an allow doesn't lift. */
const uncovered = (r: Rule) => {
  if (r.effect !== 'allow' || (r.principal.type !== 'user' && r.principal.type !== 'role')) return [];
  return permissionsOf(r.target).filter((p) => !r.grants.includes(p));
};
const permissionsOf = (t: Target) => [...new Set(covered(t).flatMap((c) => c.userPermissions ?? []))];

// --- Rules: the commands ---

const targetOption = {
  name: 'target',
  type: 'string',
  rest: true,
  description: 'A command (`quote add`), or a whole plugin (`plugin:quotes`)',
} as const;
const principalOption = {
  name: 'principal',
  type: 'string',
  description: 'Who (@user, @role, everyone) or where (#channel, category:Name, everywhere)',
} as const;

const setting = (effect: 'allow' | 'deny'): Command => ({
  name: effect,
  description:
    effect === 'allow'
      ? "Let someone use a command, or let it be used somewhere. A user or role doesn't need the command's permissions then."
      : 'Keep someone from using a command, or keep it out of a channel.',
  options: [principalOption, targetOption],
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    const target = readTarget(ctx.options.target as string, guildId, ctx.prefix);
    if (typeof target === 'string') return ctx.reply(refusal('Not set', target));
    const principal = await readPrincipal(ctx, ctx.options.principal as string);
    if (typeof principal === 'string') return ctx.reply(refusal('Not set', principal));

    let grants: PermissionString[] = [];
    if (effect === 'allow' && (principal.type === 'user' || principal.type === 'role')) {
      if (!covered(target).length)
        return ctx.reply(refusal('Not set', `${code(targetText(target))} isn't running, so what it needs can't be checked`));
      grants = permissionsOf(target);
      // Nobody hands out what they don't have. Guild-wide: a channel's overwrite mustn't become everywhere's.
      if (!(await hasRole(ctx.user, 'root'))) {
        const member = await ctx.member();
        const lacking = grants.filter((p) => !member?.permissions.has(p));
        if (lacking.length)
          return ctx.reply(
            refusal('Not set', `${code(targetText(target))} needs ${labels(lacking)}, which you don't have in this whole server yourself`),
          );
      }
    }
    const rule: Rule = { target, principal, effect, grants };
    let before: Rule | undefined;
    try {
      before = await setRule(guildId, rule, who(ctx));
    } catch (error) {
      return ctx.reply(refusal('Not set', (error as Error).message));
    }
    await record(ctx, 'community.rule.set', targetText(target), { effect, ...principal, ...(grants.length ? { grants } : {}) });
    const names = await naming(ctx, [rule]);
    const notes = [
      grants.length > 0 && `They don't need ${labels(grants)} for it.`,
      before && before.effect !== effect && `It was ${before.effect}.`,
      target.type === 'plugin' && 'A rule on one of its commands goes before this one.',
    ];
    return ctx.reply(card('ok', ['Rule set', ruleText(rule, names), ...notes]));
  },
});

const clearCmd: Command = {
  name: 'clear',
  description: "Remove a rule, or all of a target's rules.",
  options: [{ ...principalOption, description: 'As in the rule, or `all`' }, targetOption],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    const target = readTarget(ctx.options.target as string, guildId, ctx.prefix);
    if (typeof target === 'string') return ctx.reply(refusal('Nothing removed', target));
    const typed = (ctx.options.principal as string).trim();
    const about = rulesIn(guildId).filter((r) => sameTarget(r.target, target));
    if (!about.length) return ctx.reply(card('plain', `There are no rules on ${code(targetText(target))}.`));
    let answer = (content: Card): Promise<unknown> => ctx.reply(content);
    let principal: Principal | undefined;
    if (typed.toLowerCase() === 'all') {
      const names = await naming(ctx, about);
      const { ok, no, prompt } = await confirm(
        ctx,
        card('ask', [`Remove every rule on ${code(targetText(target))}?`, '', ...about.map((r) => `• ${ruleText(r, names)}`)]),
      );
      if (!ok) return void (await prompt.edit(no()));
      answer = (content) => prompt.edit(content);
    } else {
      // One that's gone from the server is still known by its ID.
      const id = /(\d+)>?$/.exec(typed)?.[1];
      const byId = id ? about.find((r) => r.principal.id === id) : undefined;
      const read = byId?.principal ?? (await readPrincipal(ctx, typed));
      if (typeof read === 'string') return ctx.reply(refusal('Nothing removed', read));
      principal = read;
      if (!about.some((r) => samePrincipal(r.principal, read)))
        return ctx.reply(card('plain', `There's no such rule on ${code(targetText(target))}.`));
    }
    const gone = await clearRules(guildId, target, principal);
    for (const r of gone) await record(ctx, 'community.rule.clear', targetText(target), { effect: r.effect, ...r.principal });
    const names = await naming(ctx, gone);
    await answer(
      card('ok', [
        gone.length === 1 ? 'Rule removed' : `Removed ${gone.length} rules on ${code(targetText(target))}`,
        ...gone.map((r) => ruleText(r, names)),
      ]),
    );
  },
};

const checkCmd: Command = {
  name: 'check',
  description: 'Whether someone may use a command in a channel, and what decides it.',
  options: [
    { name: 'user', type: 'member', description: 'Who' },
    { name: 'channel', type: 'channel', description: 'Where' },
    { ...targetOption, description: 'The command' },
  ],
  run: async (ctx) => {
    const target = readTarget(ctx.options.target as string, ctx.guildId!, ctx.prefix);
    if (typeof target === 'string') return ctx.reply(refusal("Can't check", target));
    const found = target.type === 'command' ? resolveCommand(target.name.split(' ')[0]!, target.name.split(' ').slice(1)) : null;
    if (!found || found.args.length) return ctx.reply(refusal("Can't check", `name a command, not ${code(targetText(target))}`));
    const { command } = found;
    const member = ctx.options.user as GuildMember;
    const channel = ctx.options.channel as Named;
    const access = await checkAccess(
      { ...ctx, user: member.user, guildId: ctx.guildId, channelId: channel.id, member: async () => member },
      command,
    );
    const names = await naming(ctx, access.by ? [access.by] : []);
    const rule = access.by ? ruleText(access.by, names) : '';
    const what = `${code(member.user.username)} · ${code(`#${channel.name ?? channel.id}`)} · ${code(command.name)}`;
    if (access.ok) {
      const why = (await hasRole(member.user, 'root'))
        ? "bot root, so rules don't apply"
        : rule
          ? `by the rule: ${rule}`
          : command.userPermissions?.length
            ? `no rule decides it, and they have ${labels(command.userPermissions)}`
            : 'no rule decides it, and everyone can by default';
      return ctx.reply(card('ok', [`✅ ${what}`, `Allowed: ${why}.`]));
    }
    const off = access.why === 'off' ? offBecause(command.load!, ctx.guildId!) : [];
    const lacks = access.by ? uncovered(access.by) : [];
    const why = {
      off: `${ids(off)} is off in this server`,
      where: `it's kept out of there by the rule: ${rule}`,
      who: `by the rule: ${rule}`,
      permissions: `${access.say?.replace(/^🔒 /, '')}${rule && access.by!.effect === 'allow' ? ` (the rule ${rule} lets them${lacks.length ? `, but doesn't cover ${labels(lacks)}; set it again to include that` : ''})` : ''}`,
      role: access.say?.replace(/^🔒 /, ''),
      guild: access.say?.replace(/^🔒 /, ''),
    }[access.why];
    return ctx.reply(card('bad', [`⛔ ${what}`, `Not allowed: ${why}${/[.)]$/.test(why ?? '') ? '' : '.'}`]));
  },
};

const rulesCmd: Command = {
  name: 'rules',
  description: 'Who may use which command in this server, and where: every rule, or those that decide about one target.',
  options: [{ ...targetOption, required: false }],
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    let list = rulesIn(guildId);
    const typed = ctx.options.target as string | undefined;
    let title = 'Rules in this server';
    if (typed) {
      const target = readTarget(typed, guildId, ctx.prefix);
      if (typeof target === 'string') return ctx.reply(refusal("Can't show them", target));
      // Its own, and what applies when those don't: its group's and its plugin's.
      const [first, ...rest] = target.name.split(' ');
      const command = target.type === 'command' ? resolveCommand(first!, rest)?.command : undefined;
      const about = command?.name === target.name ? targetsOf(command) : [target];
      list = list.filter((r) => about.some((t) => sameTarget(t, r.target)));
      title = `Rules that decide about ${targetText(target)}`;
    }
    if (!list.length)
      return ctx.reply(
        card('plain', [
          typed ? `No rules on ${code(typed)}` : 'No rules',
          typed ? 'Its own permissions decide.' : `\`${ctx.prefix}help community rules\` shows how to set one.`,
        ]),
      );
    const names = await naming(ctx, list);
    const byTarget = new Map<string, Rule[]>();
    for (const r of list) byTarget.set(targetText(r.target), [...(byTarget.get(targetText(r.target)) ?? []), r]);
    const lines = [...byTarget]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([name, about]) => {
        const missing = covered(about[0]!.target).length ? '' : ' · inactive: not here now';
        return [
          `**${plain(name, 100)}**${missing}`,
          ...about.map((r) => {
            const lacks = uncovered(r);
            return `- ${r.effect} ${names.text(r.principal, true)}${names.gone(r.principal) ? ` · inactive: that ${r.principal.type} is gone` : ''}${lacks.length ? ` · doesn't cover ${labels(lacks)}` : ''}`;
          }),
        ];
      });
    const pages = chunk(lines, 25);
    return paginate(ctx, pages.length, (page) =>
      new EmbedBuilder()
        .setTitle(clip(title, 200))
        .setDescription(clip(pages[page]!.join('\n'), 4000))
        .setFooter({
          text: `A command's rule goes before its plugin's; a user before a role before everyone${pages.length > 1 ? ` · page ${page + 1}/${pages.length}` : ''}`,
        }),
    );
  },
  subcommands: [setting('allow'), setting('deny'), clearCmd, checkCmd],
};

// --- Settings ---

const perGuildKeys = (scope: string) => describeScope(scope).filter((s) => s.def.perGuild && !s.def.secret);
/** Scopes with something a guild can set: the core's, and running plugins'. */
const guildScopes = () => scopes().filter((s) => (s === 'core' || plugins.some((p) => p.meta.id === s)) && perGuildKeys(s).length > 0);

function shown(def: SettingDef, scope: string, key: string, guildId: string) {
  const { value, source } = resolve(scope, key, guildId);
  if (source === 'guild') return `${code(String(value), 200)} · set here`;
  if (value === undefined) return '— · not set';
  // An ID or address set for the whole bot may be about another server: not this one's to see.
  if ((def.type === 'id' || def.type === 'url') && source !== 'default') return "set by the bot's admins";
  return `${code(String(value), 200)} · ${source === 'default' ? 'default' : "set by the bot's admins"}`;
}

/**
 * Whether an ID names something of another guild: a guild's managers mustn't point the bot at a channel elsewhere.
 * One that names nothing the bot knows (a user, a message) is let through.
 */
async function isElsewhere(client: Client, id: string, guildId: string) {
  if (id === guildId) return false;
  for (const g of client.guilds.values()) {
    if (g.id === guildId) continue;
    if (g.id === id || g.roles.has(id) || g.channels.has(id)) return true;
  }
  const channel = (client.channels.get(id) ?? (await client.channels.resolve(id).catch(() => null))) as { guildId?: string | null } | null;
  return !!channel && channel.guildId !== guildId;
}

/** Why the caller can't change this one for their server, or null. */
async function settingRefusal(ctx: CommandContext, scope: string, key: string): Promise<string | null> {
  if (!guildScopes().includes(scope)) return `no settings for a server under ${code(scope)}`;
  const def = definitionsOf(scope)[key];
  if (!def?.perGuild || def.secret)
    return `${code(key)} isn't a setting a server can change (\`${ctx.prefix}community config\` lists them)`;
  return checkRootOnly(ctx, scope, key).then(
    () => null,
    (error) => (error as Error).message,
  );
}

const configCmd: Command = {
  name: 'config',
  description: "This server's own settings: the bot's (prefix, time zone, ...) and its plugins'.",
  options: [{ name: 'scope', type: 'string', required: false, description: 'Only `core`, or one plugin by its id' }],
  run: async (ctx) => {
    const guildId = ctx.guildId!;
    const only = ctx.options.scope as string | undefined;
    const list = guildScopes().filter((s) => !only || s === only);
    if (!list.length) return ctx.reply(card('plain', `No settings for a server under ${code(only ?? 'core')}.`));
    const blocks = list.flatMap((scope) =>
      perGuildKeys(scope).map(({ key, def }) => `**${scope} ${key}** · ${shown(def, scope, key, guildId)}\n*${plain(def.description)}*`),
    );
    const pages = chunk(blocks, 8);
    return paginate(ctx, pages.length, (page) =>
      new EmbedBuilder()
        .setTitle("This server's settings")
        .setDescription(clip(pages[page]!.join('\n\n'), 4000))
        .setFooter({
          text: `${ctx.prefix}community config set <scope> <key> <value>${pages.length > 1 ? ` · page ${page + 1}/${pages.length}` : ''}`,
        }),
    );
  },
  subcommands: [
    {
      name: 'set',
      description: 'Set something for this server only.',
      options: [
        { name: 'scope', type: 'string', description: 'core, or a plugin by its id' },
        { name: 'key', type: 'string', description: 'The setting' },
        { name: 'value', type: 'string', rest: true, description: 'Its value here (a #channel or @role works where an ID is wanted)' },
      ],
      run: async (ctx) => {
        const guildId = ctx.guildId!;
        const { scope, key } = ctx.options as { scope: string; key: string };
        const refused = await settingRefusal(ctx, scope, key);
        if (refused) return ctx.reply(refusal('Not set', refused));
        const def = definitionsOf(scope)[key]!;
        let value = (ctx.options.value as string).replace(/^(["'])([\s\S]*)\1$/, '$2');
        if (!value) return ctx.usage();
        if (def.type === 'id') {
          value = /^<(?:@&|@!?|#)(\d+)>$/.exec(value.trim())?.[1] ?? value.trim();
          if (isId(value) && (await isElsewhere(ctx.client, value, guildId)))
            return ctx.reply(refusal('Not set', `${code(value)} isn't in this server`));
        }
        // Every server shares the bot's API rate limit, so the bot-wide cooldown is the least there is.
        const least = coreSettings.cooldown();
        if (scope === 'core' && key === 'cooldown' && Number(value) < least)
          return ctx.reply(refusal('Not set', `a server's cooldown can't be shorter than the bot's, ${least} seconds`));
        try {
          const stored = await setSetting(scope, key, value, who(ctx), guildId);
          await record(ctx, 'community.setting.set', `${scope}.${key}`, { value: stored });
          return ctx.reply(card('ok', [`Set \`${scope}.${key}\` in this server`, code(String(stored))]));
        } catch (error) {
          return ctx.reply(refusal('Not set', (error as Error).message));
        }
      },
    },
    {
      name: 'unset',
      description: "Back to what the bot's admins set, or the default.",
      options: [
        { name: 'scope', type: 'string', description: 'core, or a plugin by its id' },
        { name: 'key', type: 'string', description: 'The setting' },
      ],
      run: async (ctx) => {
        const guildId = ctx.guildId!;
        const { scope, key } = ctx.options as { scope: string; key: string };
        const refused = await settingRefusal(ctx, scope, key);
        if (refused) return ctx.reply(refusal('Not changed', refused));
        try {
          await unsetSetting(scope, key, guildId);
          await record(ctx, 'community.setting.unset', `${scope}.${key}`);
          return ctx.reply(card('ok', [`\`${scope}.${key}\` is back`, `Now: ${shown(definitionsOf(scope)[key]!, scope, key, guildId)}`]));
        } catch (error) {
          return ctx.reply(refusal('Not changed', (error as Error).message));
        }
      },
    },
  ],
};

export const communityGroup: Command = {
  name: 'community',
  aliases: ['server'],
  description: 'Run the bot in your server: which plugins are on, who may use what and where, and its settings here.',
  guildOnly: true,
  userPermissions: ['ManageGuild'],
  cooldown: 0,
  botPermissions: ['EmbedLinks'], // nothing of a plugin's is mounted here
  subcommands: [pluginsCmd, rulesCmd, configCmd],
};

export const communityModule: Module = {
  id: 'community',
  title: 'Community',
  description: 'For the people who run a server (Manage community).',
  commands: [communityGroup],
};
