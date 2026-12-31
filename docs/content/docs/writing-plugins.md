---
title: Writing plugins
description: From an empty folder to a published plugin.
weight: 4
---

A plugin is a folder with a `package.json` and an `index.ts`. There's no build step: the bot runs TypeScript directly. This page
explains how the parts work together. The [API reference](api:BotAPI) has every field.

## Your first plugin

On a bot you use for development, make `plugins/local/hello/` with two files.

**`package.json`** tells the bot what the plugin is, without running it:

```json
{
  "name": "barista-plugin-hello",
  "version": "1.0.0",
  "type": "module",
  "description": "Says hello.",
  "barista": {
    "api": "1.0",
    "fluxer": "3",
    "id": "hello",
    "title": "Hello"
  }
}
```

**`index.ts`** exports a function that gets the bot's helpers and returns your commands:

```ts
import type { PluginFactory } from 'barista';

const plugin: PluginFactory = (bot) => ({
  commands: [
    bot.command({
      name: 'hello',
      description: 'Say hello to someone.',
      options: [{ name: 'who', type: 'user', required: false, description: 'Who to greet' }],
      run: async (ctx) => {
        const user = ctx.options.who ?? ctx.user;
        return ctx.reply(`Hello, ${user.username}!`);
      },
    }),
  ],
});

export default plugin;
```

Then, in chat:

```text
!root plugins enable local/hello
!hello
```

After you change the code, restart the bot with `!root restart`. Stopping and starting the plugin isn't enough: that runs the code
already in memory.

For a complete example, see [`whoami`](https://github.com/bitrot-cafe/barista/tree/main/examples/plugins/whoami).

### Three rules

1. **Import only types** from `barista` and `@fluxerjs/core`, with `import type`. At runtime, everything comes from `bot`,
   including the Fluxer library as `bot.fluxer`.
2. **Keep state inside the function,** not at the top of the file. A plugin can be stopped and started again in the same process, and
   then the function runs again but the file doesn't.
3. **Don't write into your own folder, and don't read `process.env`.** Use storage and settings, and
   `os.tmpdir()` for scratch files. The bot resets repo folders at every start.

## Describing your plugin

These go in `package.json`, under `"barista"`:

| Field | What it does |
|---|---|
| `api` | Required. The bot version you wrote it for, as `major.minor`. See [Versions](#versions) |
| `fluxer` | Required. The fluxer.js versions it works with, as a semver range |
| `id` | Required. Lower case letters, digits and `-`. It names your settings, data and config file, so don't change it later |
| `title` | The display name |
| `config` | Your [settings](#settings) |
| `cooldown` | The default cooldown for your commands |
| `roles` | Bot roles that your commands use, besides `root` and `admin` |
| `requires` | [Other plugins](#using-another-plugin) you use, with a version range |
| `requireOneOf` | Groups of settings of which at least one has to be set |
| `allowScripts` | npm packages whose install scripts have to run |

If you use npm packages, list them under `dependencies` and commit a `package-lock.json` (npm 7 or later). Packages from git or
from a folder are refused.

In messages, use `bot.id` for your plugin's id. Root can run it under another one.

## Commands

A [`Command`](api:Command) has a `name`, a `description` and a `run`. These decide who can use it:

| Field | What it does |
|---|---|
| `userPermissions` | Server permissions that the caller needs |
| `botPermissions` | Permissions that the bot needs. They're checked first, and included in the bot's invite link |
| `requiredRole` | A bot role. With `admin` or `root`, the command moves under `!admin` or `!root` |
| `guildOnly` | Not in direct messages |
| `cooldown` | Seconds per user, or per server or for the whole bot: `{ seconds: 86400, per: 'guild' }` |

Declare permissions here instead of checking them yourself. Servers can set their own rules on commands, and those only work with
what's declared.

Commands can have `aliases` and `subcommands`. Names have to be unique across all plugins: if two claim the same one, neither plugin
loads.

### Options

With `options`, the bot reads and checks what was typed before `run`. Wrong input gets a short answer and the usage line, and
doesn't count toward the cooldown. Wrapped in `bot.command`, `ctx.options` has the right types:

```ts
const give = bot.command({
  name: 'give',
  description: 'Give someone points.',
  options: [
    { name: 'user', type: 'member', description: 'Who gets them' },
    { name: 'amount', type: 'int', min: 1, max: 1000, default: 10 },
    { name: 'reason', type: 'string', rest: true, required: false },
  ],
  run: async (ctx) => ctx.reply(`${ctx.options.amount} to ${ctx.options.user.displayName}`),
});
```

The types are `string`, `int`, `number`, `bool`, `user`, `member`, `channel` and `role`. [`CommandOption`](api:CommandOption) explains what each one
accepts. People can give options in order or by name: `!give @sam --reason thanks`.

A `channel` can be one that the caller can't see. Check with `bot.permissionsIn` before you show or use it.

### The context

`run` gets a [`CommandContext`](api:CommandContext), usually called `ctx`:

- **What was typed:** `options`, or the plain `args` and `rest`.
- **Who and where:** `user`, `guildId` (null in direct messages), `channelId`, `guild()`, `member()`, `attachments`.
- **Answering:** `reply`, `dm`, `react`, `typing`. `dm` fails when someone doesn't accept messages from the bot, so catch that.
- **Didn't count:** `usage()` shows the usage line, `refund()` says nothing. Neither use counts toward the cooldown.

If `run` throws, the user gets a short message with a reference, and the error is logged under your plugin's name.

## Menus

Ask a question and wait for a reaction, or for a reply with text:

```ts
const emote = await ctx.choose(results, { title: 'Results', render: (e) => e.name });
if (emote === null) return;
if (!(await ctx.confirm(`Add ${emote.name}?`))) return;
await ctx.reply(`Added ${emote.name}.`);
```

- `ctx.confirm`, `ctx.choose` and `ctx.ask` ask one thing. `ctx.paginate` shows pages without waiting.
- For several steps in one message, use `ctx.menu()`. See [`Menu`](api:Menu).
- When someone cancels, or doesn't answer for two minutes, you get `null` (or `false` from `confirm`). The message already says
  so, so you can just return.
- Only the caller can answer. List `AddReactions` in `botPermissions`.

For other uses of reactions, such as reaction roles or a poll, there's `bot.onReactions`.

## Settings

Declare them in `package.json`, and the bot takes care of the commands, the checks and the config file:

```json
"config": {
  "channel": { "type": "id", "description": "Where to post.", "perGuild": true },
  "api_key": { "type": "string", "description": "The service's API key.", "secret": true, "required": true }
}
```

```ts
const channel = bot.config.get<string>('channel', ctx.guildId);
```

- Types: `string`, `number`, `boolean`, `id`, `url`, `timezone`.
- `perGuild`: each server can set its own.
- `secret`: only ever read from `config/<id>.yaml` on the host.
- `required`: the plugin doesn't load without it.
- Read a setting when you need it. It can change at any time.

[`SettingDef`](api:SettingDef) has the rest.

## Storage

`bot.store` is a private key/value store for JSON values, in the bot's database:

```ts
const scores = bot.store.guild(guildId).user(userId);
await scores.set('best', 42);
const best = await scores.get<number>('best');
const all = await bot.store.guild(guildId).listUsers<number>('best'); // everyone's, for a leaderboard
```

**Store anything about a user under `.user(id)`,** not in a key or value of your own. That's how the bot finds and deletes it when
someone asks.

## Scheduled jobs

For work that has to happen later, even if the bot restarts in between. The handler is code; the job is stored:

```ts
const plugin: PluginFactory = (bot) => ({
  commands: [],
  jobs: {
    remind: async (job, { client }) => {
      const { channelId, text } = job.payload as { channelId: string; text: string };
      await client.channels.send(channelId, `Reminder: ${text}`);
    },
  },
  setup: async () => {
    const daily = await bot.jobs.get('daily');
    if (!daily || daily.gaveUp)
      await bot.jobs.schedule('remind', {
        key: 'daily',
        cron: '0 20 * * *',
        payload: { channelId: '1234567890123456789', text: 'Puzzle time' },
        maxLate: 3_600_000, // still worth sending within the hour
        ifInterrupted: 'skip', // cut off by a crash: don't try again
      });
  },
});
```

- **When:** one of `at`, `in`, `every` or `cron`. Cron times use the server's time zone, or the `timezone` you give.
- **`maxLate` and `ifInterrupted` are required,** because only you know whether a late or repeated run does harm.
- **Schedule from `setup` or a command.** Scheduling under the same `key` replaces the job and starts its clock again, which is why the
  example checks first.
- **Set `guildId` and `userId`** if the job is about a server or a person. The bot then pauses it where the plugin is off, and
  deletes it with the person's data.
- A handler that throws is logged, not retried. After three runs cut off by crashes, the bot gives up on the job.
- After downtime, a repeating job runs once at most, not once for every time it missed.
- For waits under five seconds, use a timer.

Limits: 4 jobs of a plugin at once, 10,000 stored, 16 KB of `payload` each. See [`JobOptions`](api:JobOptions).

## Starting and stopping

- **`setup`** runs once the bot is connected. Attach event listeners and start timers here.
- **`stop`** is for finishing up. When an admin stops the plugin, it has 30 seconds; when the bot shuts down, 2 seconds.
- **`bot.signal`** aborts when time is up. Pass it to `fetch`, and end your timers and loops on it.

```ts
const plugin: PluginFactory = (bot) => ({
  commands: [],
  setup: ({ client }) => {
    client.on(bot.fluxer.Events.MessageCreate, (message) => onMessage(message)); // return the promise
    const timer = setInterval(check, 60_000);
    bot.signal.addEventListener('abort', () => clearInterval(timer));
  },
});
```

The bot removes your client listeners itself. A listener has to **return its promise**, as above, or the bot can't wait for it when
the plugin stops. Timers and connections are yours to end. If you leave one running, its calls to `bot` are refused.

A server's events don't reach your listeners while it has the plugin switched off. In your own timers, ask
`bot.isEnabledIn(guildId)`.

## Using another plugin

The other plugin returns `exports`:

```ts
export type EconomyApi = { pay(user: string, coins: number): Promise<void> };

const plugin: PluginFactory = () => ({ commands: [], exports: { pay } satisfies EconomyApi });
```

Yours lists it as `"requires": { "economy": "^1.2" }`, and calls it:

```ts
await bot.plugin<EconomyApi>('economy').pay(ctx.user.id, 50);
```

- It's running for as long as yours is. If it stops, yours stops with it and comes back with it.
- Call it from `setup` on, not earlier.
- Every call returns a promise. Exchange only data, not functions.
- The version checked is the other plugin's `version`, so raise the major version when you change an export.
- Two plugins can't require each other.

## Before you act on a person

A plugin that kicks, bans or changes someone should ask `bot.canActOn(actor, target)` first, so an admin can't use the bot against
root. Record actions that someone may ask about later with `bot.audit`.

## Publishing

Put your plugin in a git repo that's reachable over HTTPS. A repo can hold one plugin, or several, each in its own folder. Others add it with
`!root plugins add <url>`.

To check types in your own repo, clone Barista next to it, point `barista` at its types in `tsconfig.json`, and add `@fluxerjs/core`
as a dev dependency. [barista-plugins](https://github.com/bitrot-cafe/barista-plugins) is set up that way.

```json
"paths": { "barista": ["../barista/src/plugin.ts"] }
```

## Versions

Your plugin declares two versions, and the bot checks both before it runs any of your code.

**`api`** is the bot's own `major.minor`. `"1.0"` means 1.0 or later, up to but not including 2.0. The API is stable: minor releases only
add to it, and **only a new major version can break plugins.**

**`fluxer`** is a semver range for [fluxer.js](https://fluxer.js.org), such as `"3"` or `"3 || 4"`. The users, servers and messages you
get are its objects, so they follow its versions, not the bot's. When the bot moves to a new major version of fluxer.js, that's a minor
release of the bot. Plugins whose range doesn't include it don't load until their author widens it.

| Your plugin | Result |
|---|---|
| Both fit | It loads |
| One doesn't fit, or is missing | It doesn't load, and `!root plugins list` says why |
| One isn't a valid version or range | It can't be enabled |

Root sees whether a plugin fits before confirming an `add`, `enable` or `update`. `!about` shows both of the bot's versions.
