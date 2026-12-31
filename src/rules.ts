import type { PermissionString } from '@fluxerjs/core';
import { type Db, db } from './db/index.js';
import type { PluginLoad } from './guard.js';
import { createLogger } from './logger.js';

/*
 * Guild rules: what the people who run a guild decided for it (community.ts is their commands).
 *
 * - The switch: a plugin is off in a guild. None of it runs there: its everyday commands are silent, that guild's
 *   events don't reach it (guard.ts), and its jobs for that guild wait (jobs.ts). It's also off wherever a plugin it
 *   requires is; that's worked out, never stored.
 * - Rules: allow or deny, a principal, a target. Who (user, role, everyone) and where (channel, category,
 *   everywhere) are decided on their own, and both must pass (permissions.ts).
 *
 * All of it is held in memory: events are filtered synchronously. Writes go one at a time, database first.
 */

export type Target = { type: 'command' | 'plugin'; name: string };
export type PrincipalType = 'user' | 'role' | 'everyone' | 'channel' | 'category' | 'everywhere';
/** `id` is empty for everyone and everywhere. */
export type Principal = { type: PrincipalType; id: string };
export type Rule = {
  target: Target;
  principal: Principal;
  effect: 'allow' | 'deny';
  /**
   * A user or role allow lets its holder past these permissions: the ones the target's commands asked for when it
   * was made (and its maker had). One a command asks for since then is still needed.
   */
  grants: PermissionString[];
};

/** So one guild can't fill the memory. */
export const MAX_RULES = 200;

/** Guild -> ids of the plugins it switched off. */
const off = new Map<string, Set<string>>();
/** Guild -> its rules, by keyOf. */
const rules = new Map<string, Map<string, Rule>>();

const keyOf = (t: Target, p: Principal) => `${t.type}:${t.name}|${p.type}:${p.id}`;

const inside = <T>(map: Map<string, T>, guildId: string, make: () => T): T => {
  let found = map.get(guildId);
  if (!found) map.set(guildId, (found = make()));
  return found;
};

/** A rule's stored `grants`. Unreadable: none (the strict reading: the allow lifts nothing), rather than no bot for every guild. */
function readGrants(text: string, guild: string, target: string): PermissionString[] {
  try {
    const grants: unknown = JSON.parse(text);
    if (Array.isArray(grants) && grants.every((g) => typeof g === 'string')) return grants as PermissionString[];
  } catch {}
  // Made here: logger.ts imports this file (through permissions.ts), so it may not be ready when this one loads.
  createLogger('rules').warn('A guild rule has unreadable grants: it lifts no permissions until it is set again', { guild, target });
  return [];
}

/** Load both tables. Call once after the database is open; a table that can't be read must stop the bot (it would open what guilds closed). */
export async function loadRules() {
  off.clear();
  rules.clear();
  for (const r of await db().selectFrom('guild_plugins_off').select(['guild_id', 'plugin_id']).execute())
    inside(off, r.guild_id, () => new Set<string>()).add(r.plugin_id);
  for (const r of await db().selectFrom('guild_rules').selectAll().execute()) {
    const rule: Rule = {
      target: { type: r.target_type, name: r.target },
      principal: { type: r.principal_type, id: r.principal_id },
      effect: r.effect,
      grants: readGrants(r.grants, r.guild_id, r.target),
    };
    inside(rules, r.guild_id, () => new Map<string, Rule>()).set(keyOf(rule.target, rule.principal), rule);
  }
}

let last: Promise<unknown> = Promise.resolve();
/** One write at a time, so memory ends up as the database does. */
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = last.then(work);
  last = run.catch(() => {});
  return run;
}

// --- The switch ---

/** Ids of the plugins that keep `load` off in a guild: itself, or ones it requires, at any depth. Empty: it's on. */
export function offBecause(load: PluginLoad, guildId: string): string[] {
  const here = off.get(guildId);
  if (!here?.size) return [];
  const found = new Set<string>();
  const seen = new Set<PluginLoad>();
  const walk = (l: PluginLoad) => {
    if (seen.has(l)) return;
    seen.add(l);
    if (here.has(l.id)) found.add(l.id);
    for (const used of l.uses.values()) walk(used);
  };
  walk(load);
  return [...found];
}

/** Is the plugin off in this guild? False outside guilds. */
export const offIn = (load: PluginLoad, guildId: string | null | undefined) =>
  off.size > 0 && !!guildId && offBecause(load, guildId).length > 0;

/** Whether any guild switched anything off: the event guard's quick way out. */
export const anyOff = () => off.size > 0;

/** The plugins a guild switched off itself. */
export const switchedOff = (guildId: string): ReadonlySet<string> => off.get(guildId) ?? new Set();

/** How many guilds switched a plugin off, and how many rules name it. */
export const countsFor = (id: string) => ({
  off: [...off.values()].filter((ids) => ids.has(id)).length,
  rules: [...rules.values()].reduce(
    (n, map) => n + [...map.values()].filter((r) => r.target.type === 'plugin' && r.target.name === id).length,
    0,
  ),
});

/** Switch a plugin off or on in a guild. False if it already was. */
export function switchPlugin(guildId: string, id: string, on: boolean, by: string): Promise<boolean> {
  return serial(async () => {
    if (switchedOff(guildId).has(id) !== on) return false;
    if (on) {
      await db().deleteFrom('guild_plugins_off').where('guild_id', '=', guildId).where('plugin_id', '=', id).execute();
      const here = off.get(guildId);
      here?.delete(id);
      if (!here?.size) off.delete(guildId);
    } else {
      await db()
        .insertInto('guild_plugins_off')
        .values({ guild_id: guildId, plugin_id: id, updated_at: new Date().toISOString(), updated_by: by })
        .execute();
      inside(off, guildId, () => new Set<string>()).add(id);
    }
    return true;
  });
}

// --- Rules ---

export const rulesIn = (guildId: string): Rule[] => [...(rules.get(guildId)?.values() ?? [])];
export const sameTarget = (a: Target, b: Target) => a.type === b.type && a.name === b.name;
export const samePrincipal = (a: Principal, b: Principal) => a.type === b.type && a.id === b.id;

const rowOf = (guildId: string, r: Rule, by: string | null) => ({
  guild_id: guildId,
  target_type: r.target.type,
  target: r.target.name,
  principal_type: r.principal.type,
  principal_id: r.principal.id,
  effect: r.effect,
  grants: JSON.stringify(r.grants),
  updated_at: new Date().toISOString(),
  updated_by: by,
});

const put = (conn: Db, row: ReturnType<typeof rowOf>) =>
  conn
    .insertInto('guild_rules')
    .values(row)
    .onConflict((oc) =>
      oc.columns(['guild_id', 'target_type', 'target', 'principal_type', 'principal_id']).doUpdateSet({
        effect: row.effect,
        grants: row.grants,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
      }),
    )
    .execute();

const drop = (conn: Db, guildId: string, r: Rule) =>
  conn
    .deleteFrom('guild_rules')
    .where('guild_id', '=', guildId)
    .where('target_type', '=', r.target.type)
    .where('target', '=', r.target.name)
    .where('principal_type', '=', r.principal.type)
    .where('principal_id', '=', r.principal.id)
    .execute();

/** Set a rule, replacing the one for the same principal and target (returned). Throws at MAX_RULES. */
export function setRule(guildId: string, rule: Rule, by: string): Promise<Rule | undefined> {
  return serial(async () => {
    const key = keyOf(rule.target, rule.principal);
    const before = rules.get(guildId)?.get(key);
    if (!before && (rules.get(guildId)?.size ?? 0) >= MAX_RULES)
      throw new Error(`this server has ${MAX_RULES} rules, the most it may have`);
    await put(db(), rowOf(guildId, rule, by));
    inside(rules, guildId, () => new Map<string, Rule>()).set(key, rule);
    return before;
  });
}

/** Remove a target's rules (one principal's, or all). Returns them. */
export function clearRules(guildId: string, target: Target, principal?: Principal): Promise<Rule[]> {
  return serial(async () => {
    const here = rules.get(guildId);
    const gone = rulesIn(guildId).filter((r) => sameTarget(r.target, target) && (!principal || samePrincipal(r.principal, principal)));
    for (const r of gone) {
      await drop(db(), guildId, r);
      here?.delete(keyOf(r.target, r.principal));
    }
    if (!here?.size) rules.delete(guildId);
    return gone;
  });
}

/** Two rules for one principal and target, as one: deny wins, and two allows grant only what both do. */
const stricter = (a: Rule, b: Rule): Rule =>
  a.effect === 'deny' ? a : b.effect === 'deny' ? b : { ...a, grants: a.grants.filter((p) => b.grants.includes(p)) };

/**
 * A plugin's id changes (`!root plugins id`): the guilds' decisions about it move with it, so a "no" isn't undone by
 * it. What's under the new id already is merged, strictly. `also` runs in the same transaction (storing the id).
 * `load`: the plugin's, if it's running. It takes the new id in the same step as memory does, so while it's being
 * stopped it stays off where it was.
 */
export function moveRules(
  { from, to, by, load }: { from: string; to: string; by: string; load?: PluginLoad },
  also: (conn: Db) => Promise<unknown>,
): Promise<void> {
  return serial(async () => {
    const guildsOff = [...off].filter(([, ids]) => ids.has(from)).map(([guildId]) => guildId);
    const target: Target = { type: 'plugin', name: to };
    const moves = [...rules].flatMap(([guildId, map]) =>
      [...map.values()]
        .filter((r) => r.target.type === 'plugin' && r.target.name === from)
        .map((old) => {
          const moved: Rule = { ...old, target };
          const there = map.get(keyOf(target, old.principal));
          return { guildId, old, rule: there ? stricter(there, moved) : moved };
        }),
    );
    await db()
      .transaction()
      .execute(async (trx) => {
        await also(trx);
        for (const guildId of guildsOff)
          await trx
            .insertInto('guild_plugins_off')
            .values({ guild_id: guildId, plugin_id: to, updated_at: new Date().toISOString(), updated_by: by })
            .onConflict((oc) => oc.columns(['guild_id', 'plugin_id']).doNothing())
            .execute();
        await trx.deleteFrom('guild_plugins_off').where('plugin_id', '=', from).execute();
        for (const m of moves) {
          await drop(trx, m.guildId, m.old);
          await put(trx, rowOf(m.guildId, m.rule, by));
        }
      });
    // No await from here on: an event sees all of it moved, or none.
    if (load) load.id = to;
    for (const guildId of guildsOff) {
      const ids = off.get(guildId);
      ids?.add(to);
      ids?.delete(from);
    }
    for (const m of moves) {
      const map = rules.get(m.guildId);
      map?.delete(keyOf(m.old.target, m.old.principal));
      map?.set(keyOf(m.rule.target, m.rule.principal), m.rule);
    }
  });
}

/**
 * For deleting data (data.ts): `run` deletes the rows, with no other rule change in between; then memory loses the rules
 * naming the user, or everything about the plugin or the guild. Nothing changes in memory if it throws.
 */
export function withRulesGone<T>(
  { userId, pluginId, guildId: gone }: { userId?: string; pluginId?: string; guildId?: string },
  run: () => Promise<T>,
): Promise<T> {
  return serial(async () => {
    const result = await run();
    if (gone !== undefined) {
      rules.delete(gone);
      off.delete(gone);
    }
    for (const [guildId, map] of rules) {
      for (const [key, r] of map)
        if ((r.principal.type === 'user' && r.principal.id === userId) || (r.target.type === 'plugin' && r.target.name === pluginId))
          map.delete(key);
      if (!map.size) rules.delete(guildId);
    }
    if (pluginId !== undefined) for (const [guildId, ids] of off) if (ids.delete(pluginId) && !ids.size) off.delete(guildId);
    return result;
  });
}

// --- Deciding ---

/** The rule that decides, and (an allow) every permission lifted at that step. */
export type Decision = { rule: Rule; grants: ReadonlySet<PermissionString> };

/** Whether a guild has rules of this kind for any of these targets: no lookups are needed otherwise. */
export function hasRules(guildId: string, targets: Target[], types: PrincipalType[]) {
  const here = rules.get(guildId);
  if (!here) return false;
  return [...here.values()].some((r) => types.includes(r.principal.type) && targets.some((t) => sameTarget(t, r.target)));
}

/**
 * Who or where. `targets` and `steps` go from most specific to least: at each target, each step in turn. The first
 * step where a rule matches decides, and deny wins within it. Null: no rule matches, so the default applies.
 */
export function decide(guildId: string, targets: Target[], steps: Principal[][]): Decision | null {
  const here = rules.get(guildId);
  if (!here) return null;
  for (const target of targets) {
    for (const step of steps) {
      const hits = step.flatMap((p) => here.get(keyOf(target, p)) ?? []);
      if (!hits.length) continue;
      const deny = hits.find((r) => r.effect === 'deny');
      if (deny) return { rule: deny, grants: new Set() };
      return { rule: hits[0]!, grants: new Set(hits.flatMap((r) => r.grants)) };
    }
  }
  return null;
}

export const EVERYONE: Principal = { type: 'everyone', id: '' };
export const EVERYWHERE: Principal = { type: 'everywhere', id: '' };
