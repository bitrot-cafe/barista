import type { Client, MessageSendOptions } from '@fluxerjs/core';
import { audit } from './audit.js';
import { CARD_MAX, card, type Card, joinLines, sentence, textOf } from './card.js';
import { awaitingApproval, loadLate, type LateFailure } from './loader.js';
import { anyRoot, ask } from './confirm.js';
import { coreSettings } from './core-settings.js';
import { approve, describeDeps, type DepsInfo } from './deps.js';
import { createLogger } from './logger.js';
import { didNotLoad } from './operate.js';
import { canEmbed } from './permissions.js';
import { labels } from './plugin-list.js';
import { disablePlugin, findPluginFolders, type PluginFolder } from './repos.js';
import { ownerId } from './roles.js';
import { MESSAGE_MAX } from './text.js';

/*
 * Dependency approvals for enabled plugins that couldn't load at startup because their lockfile was never
 * approved (or changed): mostly local plugins, and repo plugins from before 0.4. Asked once connected, in
 * the log channel, else in a DM to the application owner, else only on the console. Any bot root may
 * answer. ✅ approves, installs and loads the plugin without a restart; ❌ disables it; no answer leaves it
 * waiting until the next start. `!root plugins approve <path>` does the same as ✅.
 */

const log = createLogger('plugins');
const WAIT_MS = 6 * 3_600_000;

/** Approve a plugin's lockfile, install it and load the plugin now. Returns why it didn't load, or null. */
export async function approveAndLoad(folder: PluginFolder, info: DepsInfo, by: { id: string; username: string }, client: Client) {
  await approve(folder.path, info.lockHash, `${by.username} (${by.id})`);
  await audit('root', {
    action: 'plugin.approve',
    actor: by,
    target: folder.path,
    details: { lockHash: info.lockHash, packages: info.total, scripts: info.allowed },
  });
  log.notice(`Dependencies of ${folder.path} approved by ${by.username} (${by.id})`);
  return loadLate(folder, client);
}

/** For a load refused by a clash: what the restart will do, and how to avoid it. */
export const refusedNote = (failed: LateFailure) =>
  failed.refused ? 'At the next restart both plugins in the clash are disabled, unless you disable one of them first.' : '';

/** Where to ask. `embeds`: false unless it's certain: a dropped embed would leave a ✅ under a question nobody can read. */
async function promptTarget(client: Client) {
  const id = coreSettings.logChannel();
  if (id) {
    const channel = client.channels.get(id) ?? (await client.channels.resolve(id).catch(() => null));
    const guildId = (channel as { guildId?: string | null } | null)?.guildId ?? null;
    const embeds = !!channel && canEmbed({ client, guildId, channelId: id }) === true;
    return { embeds, send: (content: MessageSendOptions) => client.channels.send(id, content) };
  }
  const owner = ownerId();
  if (owner) {
    const user = await client.users.fetch(owner).catch(() => null);
    if (user) return { embeds: true, send: (content: MessageSendOptions) => user.send(content) };
  }
  return null;
}

/** Ask about every plugin waiting for approval. Call once, after Ready (and the owner lookup). */
export async function askApprovals(client: Client) {
  if (!awaitingApproval.size) return;
  const target = await promptTarget(client);
  if (!target) {
    log.warn(
      `${awaitingApproval.size} plugin(s) wait for their dependencies to be approved, and there's no log channel or owner to ask: use \`${coreSettings.prefix()}root plugins approve <plugin>\``,
      {
        plugins: [...awaitingApproval.keys()],
      },
    );
    return;
  }
  // A card, or its text where the bot can't embed.
  const shown = (content: MessageSendOptions) => (target.embeds ? content : textOf(content));
  const label = labels(await findPluginFolders().catch(() => []));
  // One prompt per plugin, in parallel: each can be answered on its own.
  await Promise.all(
    [...awaitingApproval.values()].map(async ({ folder, info }) => {
      try {
        const name = `\`${label(folder.path)}\``;
        const command = `\`${coreSettings.prefix()}root plugins approve ${label(folder.path)}\``;
        const text = joinLines([
          `Approve the dependencies of ${name}?`,
          "It's enabled, and waits for that to load.",
          '',
          describeDeps(folder.path, info),
          '',
          'Any bot root can answer. ✅ installs them and loads the plugin now; ❌ disables it.',
          `Or use ${command}.`,
        ]);
        // Never a ✅ under a list that was cut.
        if (text.length > (target.embeds ? CARD_MAX : MESSAGE_MAX - 200)) {
          const short = [`${name} waits for its dependencies to be approved`, "They're too much to show here.", `Use ${command}.`];
          return void (await target.send(shown(card('bad', short))));
        }
        const { answer, by, prompt, noReactions, stopped } = await ask(shown(card('ask', text)), {
          client,
          send: target.send,
          mayAnswer: anyRoot(client),
          timeoutMs: WAIT_MS,
        });
        const edit = (content: Card) => prompt.edit(shown(content));
        if (noReactions || stopped) return; // the prompt says to use the command, or why it closed
        // Approved some other way meanwhile (the approve command): nothing to do.
        if (!awaitingApproval.has(folder.path)) return edit(card('plain', [name, 'Already handled.']));
        if (answer === null) return edit(card('plain', [name, 'No answer: asked again at the next start.']));
        const user = await client.users.fetch(by!).catch(() => null);
        const actor = { id: by!, username: user?.username ?? by! };
        if (!answer) {
          await disablePlugin(folder.path);
          awaitingApproval.delete(folder.path);
          await audit('root', { action: 'plugin.disable', actor, target: folder.path, details: { reason: 'dependencies refused' } });
          log.notice(`Plugin ${folder.path} disabled by ${actor.username} (${actor.id}): dependencies refused`);
          return edit(card('ok', [`Disabled ${name}`, 'Its dependencies were refused.']));
        }
        await edit(card('plain', `Installing the dependencies of ${name}…`)).catch(() => {});
        const failed = await approveAndLoad(folder, info, actor, client);
        return edit(
          failed
            ? card('bad', [`Approved, but ${name} ${didNotLoad(failed)}`, sentence(failed.reason), refusedNote(failed)])
            : card('ok', `Approved and loaded ${name}`),
        );
      } catch (error) {
        log.error(`Couldn't ask about ${folder.path}'s dependencies`, error);
      }
    }),
  );
}
