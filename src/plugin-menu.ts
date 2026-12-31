import type { Message } from '@fluxerjs/core';
import { card, type Card } from './card.js';
import { safeMode } from './config.js';
import { Engine } from './menu.js';
import { checkAccess } from './permissions.js';
import { pageHint } from './paginate.js';
import type { CommandContext, MenuButton } from './plugin.js';
import { infoEmbed } from './plugin-info.js';
import { type Entry, entriesOf, listTitle, safeModeLine, sections } from './plugin-list.js';
import { disabledPlugins, resolveCommand, type WaitsFor } from './registry.js';
import { enabledPlugins, findPluginFolders, protectedIds } from './repos.js';
import { hasRole } from './roles.js';

/*
 * `!root plugins` and `!admin plugins` on their own: one menu, the same for both. Pick a plugin, see its details, and
 * act on it. What it offers depends on who opened it, not on which of the two they typed.
 *
 * An action is the typed command, run on the menu's message. What's offered here is only that: the command checks
 * protection, state and dependents itself, and who may run it is checked when the button is pressed.
 */

const PAGE_SIZE = 10;

type About = {
  state: Entry['state'];
  /** What it waits for, if that's known. */
  waits?: WaitsFor;
  onDisk: boolean;
  /** Its package.json can't be used. */
  broken: boolean;
  /** It has an id to protect (its package.json can be read). */
  hasId: boolean;
  isProtected: boolean;
  repo?: string;
};

/** A typed command: its path, and what it's run with. `busy`: shown until it says something, for a slow one. */
type Action = { command: string[]; target: string; busy?: string };

// Never ✅: it answers the prompt that follows, and a double press would. Nor a state's emoji (plugin-list.ts).
const BUTTONS = {
  start: ['▶️', 'start'],
  approve: ['📦', 'approve dependencies'],
  stop: ['⏹️', 'stop'],
  enable: ['🔌', 'enable'],
  disable: ['🚫', 'disable'],
  protect: ['🔒', 'protect'],
  unprotect: ['🔓', 'unprotect'],
  update: ['🔄', 'update repo'],
} as const;
type ActionKey = keyof typeof BUTTONS;

/** What someone can do to a plugin now, and (`why`) what keeps them from starting, stopping or enabling it. */
export function actionsFor(p: About, { root, safe = safeMode }: { root: boolean; safe?: boolean }): { keys: ActionKey[]; why?: string } {
  const keys: ActionKey[] = [];
  let why: string | undefined;
  if (p.state === 'available') {
    if (p.broken) why = "It can't be enabled as it is.";
    else if (root) keys.push('enable');
    else why = 'A bot root enables it.';
  } else if (!p.onDisk) {
    if (!root) why = "It's enabled, but its folder is gone: a bot root can disable it.";
  } else if (p.state === 'waiting' && p.waits === 'approval') {
    if (root) keys.push('approve');
    else why = 'A bot root approves its dependencies.';
  } else if (p.isProtected && !root) why = 'Protected: only bot root can start or stop it.';
  else if (p.state === 'running') keys.push('stop');
  else if (safe) why = "Safe mode is on: it can't be started.";
  else if (p.waits === 'restart') why = "It can't be started until the bot restarts.";
  else keys.push('start');
  if (root && p.state !== 'available') keys.push('disable');
  if (root && p.hasId) keys.push(p.isProtected ? 'unprotect' : 'protect');
  if (root && p.repo) keys.push('update');
  return { keys, why };
}

/** The list as it is now, and what the menu needs to know about each plugin on it. */
async function look(root: boolean) {
  const [folders, enabled, prot] = await Promise.all([findPluginFolders(), enabledPlugins(), protectedIds()]);
  const entries = entriesOf(folders, enabled, prot, { full: root });
  const about = (e: Entry) => {
    const folder = folders.find((f) => f.path === e.path);
    const kind = disabledPlugins.find((d) => d.path === e.path)?.kind;
    const facts: About = {
      state: e.state,
      waits: e.state === 'waiting' && kind !== 'stopped' && kind !== 'failed' ? kind : undefined,
      onDisk: !!folder,
      broken: !!folder?.problem,
      hasId: !!folder?.id,
      isProtected: !!folder?.id && prot.has(folder.id),
      repo: folder?.repo ?? undefined,
    };
    return { folder, facts };
  };
  return { entries, about };
}

/** `ctx` for a typed command about `target`, answering on `message` (or in a new one, if that can't be edited). */
const on = (ctx: CommandContext, message: Message, target?: string): CommandContext => ({
  ...ctx,
  args: target ? [target] : [],
  rest: target ?? '',
  options: target ? { plugin: target } : {},
  reply: (content) =>
    message.edit(typeof content === 'string' ? { content, embeds: [] } : content).then(
      () => message,
      () => ctx.reply(content),
    ),
});

/** Run a core command on the menu's message, if they may (still). The menu must have ended: one engine per message. */
async function run(ctx: CommandContext, message: Message, [group, ...words]: string[], target?: string) {
  const { command } = resolveCommand(group!, words)!;
  const here = on(ctx, message, target);
  const access = await checkAccess(ctx, command);
  // As text: Embed Links may be what's missing.
  if (!access.ok) return void (await here.reply({ content: access.say ?? "🔒 You can't use this here.", embeds: [] }));
  await command.run!(here);
}

export async function pluginMenu(ctx: CommandContext) {
  const { prefix } = ctx;
  const menu = new Engine({
    client: ctx.client,
    send: (content) => ctx.reply(content),
    mayAnswer: (id) => id === ctx.user.id,
    botId: ctx.client.user?.id,
  });
  let root = false;
  let last: string | undefined; // the plugin they were at: back opens its page
  try {
    for (;;) {
      root = await hasRole(ctx.user, 'root');
      const { entries } = await look(root);
      if (!entries.length) {
        const none = card('plain', [safeModeLine(), 'No plugins found.']);
        return void (menu.message ? await menu.done(none) : await ctx.reply(none));
      }
      const more = root ? ` · ${prefix}help root plugins: the other commands` : '';
      const picked = await menu.choose(entries, {
        pageSize: PAGE_SIZE,
        start: Math.floor(
          Math.max(
            0,
            entries.findIndex((e) => e.path === last),
          ) / PAGE_SIZE,
        ),
        page: (shown, page, pages): Card => {
          const number = (e: Entry) => shown.find((s) => s.item === e)!.emoji;
          const lines = sections(
            shown.map((s) => s.item),
            entries,
            (e) => `${number(e)} ${e.text}`,
          );
          return card('plain', [safeModeLine(), ...lines], {
            title: listTitle(entries),
            footer: `🛡️ protected: root only${more}\n${pageHint(page, pages, false)}`,
          });
        },
      });
      if (!picked) break;
      last = picked.path;

      // Looked up again: the list may have been open for minutes, and the buttons must match the details.
      root = await hasRole(ctx.user, 'root');
      const now = await look(root);
      const entry = now.entries.find((e) => e.path === picked.path);
      if (!entry) continue; // gone: back to the list
      const { folder, facts } = now.about(entry);
      const { keys, why } = actionsFor(facts, { root });
      const details = folder ? await infoEmbed(folder, { full: root, prefix }) : card('plain', entry.text).embeds[0]!;
      if (why) details.setFooter({ text: why });
      const actions: Record<ActionKey, Action> = {
        start: { command: ['admin', 'plugins', 'start'], target: picked.path, busy: 'Starting it…' },
        approve: { command: ['root', 'plugins', 'approve'], target: picked.path },
        stop: { command: ['admin', 'plugins', 'stop'], target: picked.path },
        enable: { command: ['root', 'plugins', 'enable'], target: picked.path },
        disable: { command: ['root', 'plugins', 'disable'], target: picked.path },
        protect: { command: ['root', 'plugins', 'protect'], target: picked.path },
        unprotect: { command: ['root', 'plugins', 'unprotect'], target: picked.path },
        update: { command: ['root', 'plugins', 'update'], target: facts.repo ?? '', busy: 'Checking its repo for updates…' },
      };
      const buttons: MenuButton<Action | 'back'>[] = [
        ...keys.map((key) => ({ emoji: BUTTONS[key][0], label: BUTTONS[key][1], value: actions[key] })),
        { emoji: '↩️', label: 'back', value: 'back' },
      ];
      const action = await menu.buttons({ content: '', embeds: [details] }, buttons);
      if (!action) break;
      if (action === 'back') continue;
      await menu.done(action.busy && card('plain', action.busy));
      return await run(ctx, menu.message!, action.command, action.target);
    }
    // ❌: the menu goes, as a prompt does. Out of time: it stays, for whoever is still reading it, and says so.
    if (menu.ended === 'cancelled') await menu.message?.edit(card('plain', 'Cancelled')).catch(() => {});
    // No reactions here: the plain list, as `list` shows it.
    if (menu.ended === 'unusable' && menu.message) await run(ctx, menu.message, [root ? 'root' : 'admin', 'plugins', 'list']);
  } catch (error) {
    // This menu's own code failed between two steps: nothing else would take its reactions off.
    await menu.end('cancelled', 'Closed: something went wrong.').catch(() => {});
    throw error;
  }
}
