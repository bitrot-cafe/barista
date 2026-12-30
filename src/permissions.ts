import type { Channel, Guild, GuildMember, Message, PermissionString } from '@fluxerjs/core';
import type { Caller } from './context.js';
import { needsGuild } from './options.js';
import { type BotCommand, requiredRolesOf } from './registry.js';
import { rolesOf } from './roles.js';
import { decide, EVERYONE, EVERYWHERE, hasRules, offIn, type Principal, type Rule, type Target } from './rules.js';

// Labels as Fluxer's UI shows them (en-US), so users can find the toggle.
// Source: fluxerapp/fluxer fluxer_app/src/features/permissions/utils/PermissionLabelDescriptors.ts
const LABELS: Partial<Record<PermissionString, string>> = {
  Administrator: 'Administrator',
  ViewAuditLog: 'View activity log',
  ManageGuild: 'Manage community',
  ManageRoles: 'Manage roles',
  ManageChannels: 'Manage channels',
  KickMembers: 'Kick members',
  BanMembers: 'Ban members',
  CreateInstantInvite: 'Create invite links',
  ChangeNickname: 'Change own nickname',
  ManageNicknames: 'Manage nicknames',
  CreateExpressions: 'Create emoji & stickers',
  ManageExpressions: 'Manage emoji & stickers',
  ManageWebhooks: 'Manage webhooks',
  SendMessages: 'Send messages',
  SendTtsMessages: 'Send TTS messages',
  ManageMessages: 'Manage messages',
  PinMessages: 'Pin messages',
  EmbedLinks: 'Embed links',
  AttachFiles: 'Attach files',
  ReadMessageHistory: 'Read message history',
  UseExternalEmojis: 'Use external emoji',
  UseExternalStickers: 'Use external stickers',
  AddReactions: 'Add reactions',
  BypassSlowmode: 'Bypass slowmode',
  ModerateMembers: 'Time out members',
  ViewChannel: 'View channel',
  ViewChannelMembers: 'View channel members',
  Connect: 'Connect to voice',
  Speak: 'Speak',
  Stream: 'Stream video',
  UseVad: 'Use voice activity',
  PrioritySpeaker: 'Priority speaker',
  MuteMembers: 'Mute members',
  DeafenMembers: 'Deafen members',
  MoveMembers: 'Move members',
  UpdateRtcRegion: 'Set voice region',
};

/** "CreateExpressions" -> "Create emoji & stickers" (falls back to "Create Expressions") */
export const permissionLabel = (name: PermissionString) => LABELS[name] ?? name.replace(/(?<=[a-z])(?=[A-Z])/g, ' ');

/*
 * Who may run a command. Checks run in this order (see checkAccess):
 *   1. Bot roles   — the command's requiredRole (inherited from its group): root, admin, or a role a
 *                    plugin defines. From permissions.yaml (roles.ts); root holds every role.
 *   2. Guild scope — commands with `guildOnly`, `userPermissions` or a member/channel/role option don't run in DMs.
 *   3. Guild rules — what the people who run the guild decided (rules.ts), for everyday commands: is its plugin on
 *                    here (root too), may it be used in this channel, may this member use it. root skips the rules.
 *   4. Guild perms — Fluxer's own permissions for the caller and the bot in that channel (roles +
 *                    channel overwrites; guild owner and Administrator pass everything). root skips the
 *                    caller's check (root can do anything), and a rule can lift it; the bot's own permissions are
 *                    always checked.
 */

/**
 * A member's effective permissions in a channel (roles + overwrites). If the channel isn't cached this
 * falls back to the member's guild-wide permissions, which ignore channel overwrites: fine for display,
 * not for access decisions (checkAccess resolves the channel instead).
 */
export function permissionsIn(member: GuildMember, guild: Guild, channelId: string) {
  const channel = guild.channels.get(channelId);
  return channel ? member.permissionsIn(channel) : member.permissions;
}

/** An everyday command: guild rules apply to it. Not one needing a bot role, nor `!community` (no locking yourself out). */
export const everyday = (c: BotCommand) => requiredRolesOf(c).length === 0 && !/^community( |$)/.test(c.name);

/** What a rule about `command` may name, most specific first: itself, its group, its plugin. */
export function targetsOf(command: BotCommand): Target[] {
  const words = command.name.split(' ');
  const targets: Target[] = words.map((_, i) => ({ type: 'command', name: words.slice(0, words.length - i).join(' ') }));
  if (command.load) targets.push({ type: 'plugin', name: command.load.id });
  return targets;
}

/** Is this everyday command's plugin off in the guild? */
export const commandOff = (command: BotCommand, guildId: string | null) =>
  !!command.load && everyday(command) && offIn(command.load, guildId);

/**
 * `say`: the refusal, or null for silence (its plugin is off here, or rules keep it out of this channel). `by`: the
 * rule that decided who may use it, or where.
 */
export type Access =
  | { ok: true; by?: Rule }
  | { ok: false; why: 'role' | 'guild' | 'off' | 'where' | 'who' | 'permissions'; say: string | null; by?: Rule };

type Lookup = { channel?: Promise<Channel>; places?: Promise<Principal[][]> };
/** Per caller, so checking many commands (help) looks the channel up once. */
const lookups = new WeakMap<Caller, Lookup>();
const lookupsOf = (caller: Caller) => {
  let found = lookups.get(caller);
  if (!found) lookups.set(caller, (found = {}));
  return found;
};

/**
 * The channel itself, from the cache, else the API. If it can't be resolved, throws rather than letting the
 * caller fall back to something wider (guild-wide permissions, or no rules).
 */
const channelOf = (caller: Caller): Promise<Channel> =>
  (lookupsOf(caller).channel ??= (async () => {
    const guild = await caller.guild();
    const channel =
      guild?.channels.get(caller.channelId) ?? (await caller.client.channels.resolve(caller.channelId).catch(() => null)) ?? null;
    if (!channel) throw new Error(`Couldn't load channel ${caller.channelId} to check permissions`);
    return channel;
  })());

/** Where the caller is, most specific first: the thread, its channel, the category, everywhere. */
const placesOf = (caller: Caller): Promise<Principal[][]> =>
  (lookupsOf(caller).places ??= (async () => {
    const here = await channelOf(caller);
    const steps: Principal[][] = [[{ type: 'channel', id: here.id }]];
    let channel = here as Channel & { parentId?: string | null };
    if (channel.isThread() && channel.parentId) {
      const guild = await caller.guild();
      const parent = guild?.channels.get(channel.parentId) ?? (await caller.client.channels.resolve(channel.parentId).catch(() => null));
      if (!parent) throw new Error(`Couldn't load channel ${channel.parentId} to check this server's rules`);
      steps.push([{ type: 'channel', id: parent.id }]);
      channel = parent as typeof channel;
    }
    if (channel.parentId) steps.push([{ type: 'category', id: channel.parentId }]);
    return [...steps, [EVERYWHERE]];
  })());

async function memberOf(caller: Caller): Promise<GuildMember> {
  const member = await caller.member();
  if (!member) throw new Error(`Couldn't load member ${caller.user.id} to check permissions`);
  return member;
}

/**
 * May the caller run `command` here? Uses the caller's guild and member lookups, so a command run right after
 * shares them. Throws if something it needs can't be loaded: the command then doesn't run.
 */
export async function checkAccess(caller: Caller, command: BotCommand): Promise<Access> {
  const held = await rolesOf(caller.user);
  const root = held.has('root');
  const missingRole = root ? undefined : requiredRolesOf(command).find((r) => !held.has(r));
  if (missingRole) return { ok: false, why: 'role', say: `🔒 Only ${roleLabel(missingRole)} can use this.` };
  const { guildId } = caller;
  if ((command.guildOnly || command.userPermissions?.length || needsGuild(command.options)) && !guildId)
    return { ok: false, why: 'guild', say: '🔒 This only works in a server.' };

  let by: Rule | undefined;
  let lifted: ReadonlySet<PermissionString> = new Set();
  if (guildId && everyday(command)) {
    if (commandOff(command, guildId)) return { ok: false, why: 'off', say: null };
    const targets = targetsOf(command);
    if (!root && hasRules(guildId, targets, ['channel', 'category', 'everywhere'])) {
      const where = decide(guildId, targets, await placesOf(caller));
      if (where?.rule.effect === 'deny') return { ok: false, why: 'where', say: null, by: where.rule };
      by = where?.rule;
    }
    if (!root && hasRules(guildId, targets, ['user', 'role', 'everyone'])) {
      const roles = hasRules(guildId, targets, ['role']) ? [...(await memberOf(caller)).roles.roleIds] : [];
      const steps: Principal[][] = [
        [{ type: 'user', id: caller.user.id }],
        roles.map((id): Principal => ({ type: 'role', id })),
        [EVERYONE],
      ];
      const who = decide(guildId, targets, steps);
      if (who?.rule.effect === 'deny')
        return { ok: false, why: 'who', say: "🔒 This server's rules don't let you use this.", by: who.rule };
      if (who) {
        by = who.rule;
        lifted = who.grants;
      }
    }
  }
  const missing = await findMissingPermissions(caller, {
    ...command,
    userPermissions: root ? [] : command.userPermissions?.filter((p) => !lifted.has(p)),
  });
  const say = missingPermissionsReply(missing);
  return say === null ? { ok: true, by } : { ok: false, why: 'permissions', say, by };
}

/**
 * Of these commands, the ones the caller can use here (whatever the bot itself lacks), and, if there are none,
 * why not: the first refusal with something to say.
 */
export async function usable(caller: Caller, list: BotCommand[]): Promise<{ list: BotCommand[]; say: string | null }> {
  const ok: BotCommand[] = [];
  let say: string | null = null;
  for (const c of list) {
    const access = await checkAccess(caller, { ...c, botPermissions: [] });
    if (access.ok) ok.push(c);
    else say ??= access.say;
  }
  return { list: ok, say };
}

/** "bot root", "bot admins", or "the bot role **x**". */
export const roleLabel = (role: string) =>
  role === 'root' ? 'bot root' : role === 'admin' ? 'bot admins' : `holders of the bot role **${role}**`;

/**
 * Which of the command's declared permissions are missing, for the bot and for the caller, in this
 * channel (roles + channel overwrites). Throws if the guild or channel can't be loaded: the command
 * then doesn't run, rather than being checked against guild-wide permissions.
 */
async function findMissingPermissions(caller: Caller, command: BotCommand) {
  const missing = { bot: [] as PermissionString[], user: [] as PermissionString[] };
  if (!caller.guildId) return missing; // DMs: nothing to check
  const guild = await caller.guild();
  // A guild message whose guild can't be loaded: the permissions can't be checked, so don't run it.
  if (!guild) throw new Error(`Couldn't load guild ${caller.guildId} to check permissions`);

  const check = async (getMember: () => Promise<GuildMember>, wanted: PermissionString[] = []) => {
    if (wanted.length === 0) return [];
    const perms = (await getMember()).permissionsIn((await channelOf(caller)) as Parameters<GuildMember['permissionsIn']>[0]);
    return wanted.filter((p) => !perms.has(p));
  };

  missing.bot = await check(async () => guild.members.me ?? guild.members.fetchMe(), command.botPermissions);
  missing.user = await check(() => memberOf(caller), command.userPermissions);
  return missing;
}

/** Whether the bot can send embeds where `at` is (a message, or a channel), going by what's cached; null if that doesn't tell. */
export function canEmbed(at: Pick<Message, 'client' | 'guildId' | 'channelId'>): boolean | null {
  if (!at.guildId) return true;
  const guild = at.client.guilds?.get(at.guildId);
  const channel = guild?.channels.get(at.channelId);
  const me = guild?.members.me;
  return me && channel ? me.permissionsIn(channel as Parameters<GuildMember['permissionsIn']>[0]).has('EmbedLinks') : null;
}

/** The API refused for lack of a permission (403). */
export function isMissingPermissionsError(error: unknown): boolean {
  const e = error as { statusCode?: number; code?: string };
  return e?.statusCode === 403 && (e.code === 'MISSING_PERMISSIONS' || e.code === undefined);
}

/**
 * Reply for a command that failed mid-run because the API refused a permission: one the command
 * didn't declare, or a channel overwrite checkAccess couldn't see. Null for any other error.
 */
export function permissionErrorReply(error: unknown): string | null {
  return isMissingPermissionsError(error)
    ? "🔒 I don't have permission to do that here. Ask an admin to check my role and this channel's permissions."
    : null;
}

function missingPermissionsReply(missing: { bot: PermissionString[]; user: PermissionString[] }): string | null {
  const list = (perms: PermissionString[]) => perms.map((p) => `**${permissionLabel(p)}**`).join(', ');
  if (missing.user.length) return `🔒 You need ${list(missing.user)} to use this.`;
  if (missing.bot.length) {
    return `🔒 I'm missing ${list(missing.bot)} here. Ask an admin to grant ${missing.bot.length > 1 ? 'them' : 'it'} to my role.`;
  }
  return null;
}
