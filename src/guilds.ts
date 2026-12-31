import { Events, type Client } from '@fluxerjs/core';
import { db } from './db/index.js';
import { createLogger } from './logger.js';
import { plural } from './text.js';

/*
 * Which guilds the bot is in, and since when; and which it left. Per-guild data belonging to a guild the
 * bot has left is orphaned, and this table is how that's told apart from a quiet guild.
 *
 * At Ready the client's guild list holds every guild from the READY payload; ones not sent in full are
 * unavailable stubs with no name yet. On Ready the table is brought in line with that list: present
 * guilds are recorded, missing ones marked as left (the bot was removed while it was offline). If READY
 * listed no guilds, the sweep is skipped and guilds are recorded as they arrive (GuildAvailable), so a
 * removal while offline goes unnoticed: the safe way to fall short. After Ready, GuildCreate means
 * "joined" and GuildDelete "removed" (the library doesn't emit GuildDelete for an outage).
 * GuildAvailable also fills in a stub's name.
 *
 * Nothing about a guild is deleted when the bot leaves (it may be back): its scheduled jobs wait (jobs.ts), and root can
 * delete what's stored (`!root data guild`). Which guilds it left is also held in memory, ahead of the database: jobs ask
 * each time one is due.
 */

const log = createLogger('guilds');

type GuildLike = { id: string; name?: string | null };

/** Every recorded guild: whether the bot left it. */
const known = new Map<string, boolean>();
/** The bot was in this guild and isn't anymore. False for one it never heard of. */
export const hasLeft = (guildId: string) => known.get(guildId) === true;

/** Startup: which guilds the bot left before. */
export async function loadGuilds() {
  known.clear();
  for (const g of await db().selectFrom('guilds').select(['guild_id', 'left_at']).execute()) known.set(g.guild_id, g.left_at !== '');
}

async function joined(guild: GuildLike) {
  known.set(guild.id, false);
  const now = new Date().toISOString();
  const name = guild.name ?? '';
  await db()
    .insertInto('guilds')
    .values({ guild_id: guild.id, name, joined_at: now, left_at: '', updated_at: now })
    .onConflict((oc) =>
      oc.column('guild_id').doUpdateSet((eb) => ({
        // An unavailable guild has no name yet: keep the one we have.
        ...(name ? { name } : {}),
        // Rejoining after leaving starts a new stay; otherwise keep the original join date.
        joined_at: eb.case().when('guilds.left_at', '!=', '').then(now).else(eb.ref('guilds.joined_at')).end(),
        left_at: '',
        updated_at: now,
      })),
    )
    .execute();
}

async function left(guildId: string) {
  known.set(guildId, true);
  const now = new Date().toISOString();
  await db().updateTable('guilds').set({ left_at: now, updated_at: now }).where('guild_id', '=', guildId).execute();
}

/**
 * Bring the table in line with the complete guild list at Ready: record every current guild, and mark
 * stored guilds that aren't in it as left. An empty list while guilds are stored is never read as "removed
 * from all of them" (it means the list isn't complete): the sweep is skipped. Returns the guilds marked left.
 */
export async function syncGuilds(current: GuildLike[]) {
  // Memory first, in one step: jobs may start right after Ready.
  if (current.length) for (const id of known.keys()) known.set(id, true);
  for (const guild of current) known.set(guild.id, false);
  for (const guild of current) await joined(guild);
  const ids = new Set(current.map((g) => g.id));
  const stored = await db().selectFrom('guilds').select('guild_id').where('left_at', '=', '').execute();
  const gone = stored.map((r) => r.guild_id).filter((id) => !ids.has(id));
  if (!gone.length) return [];
  if (!current.length) {
    log.warn(`The guild list was empty at startup while ${plural(gone.length, 'guild')} should be there; not marking them as left`);
    return [];
  }
  for (const id of gone) await left(id);
  log.notice(`Removed from ${plural(gone.length, 'guild')} while offline`, { guilds: gone });
  return gone;
}

const quietly = (what: string, work: Promise<unknown>) => work.catch((error) => log.error(`Couldn't record ${what}`, error));

/** Keep the guilds table current (see the comment at the top). `back`: the bot is in a guild again that it had left. */
export function trackGuilds(client: Client, back: () => void) {
  const present = (guild: GuildLike) => {
    const returned = hasLeft(guild.id);
    void quietly(`guild ${guild.id}`, joined(guild));
    if (returned) back();
  };
  client.on(Events.Ready, () => {
    void quietly('the guild list', syncGuilds([...client.guilds.values()]));
    back();
  });
  client.on(Events.GuildCreate, present);
  client.on(Events.GuildAvailable, present);
  client.on(Events.GuildDelete, (guild) => {
    log.notice(`Removed from guild ${guild.name ?? guild.id}`, { guild: guild.id });
    void quietly(`leaving guild ${guild.id}`, left(guild.id));
  });
}

/** Guilds the bot has left, with when. */
export const leftGuilds = () => db().selectFrom('guilds').selectAll().where('left_at', '!=', '').orderBy('left_at', 'desc').execute();
