# Barista

A [Fluxer](https://fluxer.app) bot built on [`@fluxerjs/core`](https://fluxer.js.org).
Everything runs in containers (Podman). Nothing needs to be installed on the host.

## Setup

1. Create a bot in Fluxer (User Settings → Applications), copy its token, and invite it to a server.
2. `cp .env.example .env` and set `BARISTA_TOKEN`.
   For a self-hosted instance, also set `BARISTA_INSTANCE` (e.g. `https://chat.example.com`).

## Run

```sh
podman compose up --build        # dev: hot-reloads on changes in src/
```

Production image:

```sh
podman build --target prod -t barista .
podman run --rm --env-file .env barista
```

Run pnpm or other tooling inside the container:

```sh
podman compose run --rm bot pnpm typecheck
podman compose run --rm bot pnpm add <package>
```

## Commands

The prefix is `!` by default (each server can choose its own), and mentioning the bot always works:
`@Barista help`. Commands are grouped by who may use them.

| Command | Who | Description |
| ------- | --- | ----------- |
| `!help [plugin \| command]` | everyone | What you can use here, or details for a plugin or command |
| `!about` (also `!version`, `!uptime`) | everyone | About this bot: version and commit, uptime, guilds, plugins |
| `!community …` (also `!server`) | Manage community | Run the bot in your server: plugins on or off, who may use what and where, settings (see below) |
| `!admin config …` | admin | Settings (see below) |
| `!admin status <text\|reset>` | admin | Set the bot status |
| `!admin audit [page]` | admin | Who changed what: the newest 100 entries, 10 a page |
| `!admin plugins` | admin | A menu of the plugins: pick one for its details and to act on it; also `list`, `start`, `stop` (see below) |
| `!root plugins …` | root | Install, enable, update and remove plugins (see below) |
| `!root data user <user> [--delete]` | root | What the bot stores about a user, and deleting it (see Stored data) |
| `!root data plugin <id> [--delete]` | root | What a disabled or removed plugin left behind, and deleting it |
| `!root data guild [id] [--delete]` | root | The servers the bot left; what's stored for one, and deleting it |
| `!root restart` | root | Restart the bot |
| `!root debug [on\|off]` | root | Debug mode: debug logs, error details in replies, plugin guardrails off |
| `!root helppage` | root | Regenerate the web help page |

`!admin`, `!root` and `!community` answer with embeds, so the bot needs **Embed links** where they're used. In a
channel where it can't embed, use another channel or, for `!admin` and `!root`, a DM.

A plugin's commands that need `admin` or `root` appear under those groups too (e.g. `!admin access sync`).
`!ping` and `!invite` are built-in plugins: ping is enabled on a new bot, invite isn't
(`!root plugins enable invite`).
Commands have a cooldown (default 5 seconds per user, setting `core.cooldown`); bot admins and root are exempt.

## Who administers the bot: `permissions.yaml`

Bot-wide roles live in `permissions.yaml` (in the app folder, or `BARISTA_PERMISSIONS_FILE`). It's yours: the bot
only reads it, at startup, and nothing in chat can change it. Copy `permissions.example.yaml`:

```yaml
roles:
  root:                    # plugins, restarts, debug mode: code running on the host
    users: ["1234567890123456789"]
  admin:                   # settings, status, audit log
    staff: true            # anyone with the instance Staff badge (never on fluxer.app)
    users: []
  access-sync-operator:    # a role a plugin defines (in its package.json) and checks
    users: []
```

- **The application owner is always root.** With no file at all, they're the only one.
- **root holds every role** and skips per-guild permission checks (but the bot's own missing permissions
  still stop a command). **admin** gets no powers inside guilds.
- **Immunity:** a lower rank can't act on a higher one (root > admin > everyone). Root-only settings
  (`core.debug`, `core.help_page_path`) can't be changed by admins.
- **Quote user IDs** (`"1562…"`): they're too big for YAML numbers. A malformed file stops the bot; a role
  nothing declares gets a warning (likely a typo).
- What people may do inside one server is separate: the server decides that itself, next.

## Running it in your server: `!community`

For members with **Manage community** (and bot root), in their own server only. It covers *everyday* commands: ones
that need a bot role (`!admin`, `!root`, some plugin commands) aren't a server's to change.

| Command | What it does |
|---|---|
| `!community plugins` | The plugins here, on or off |
| `!community plugins off\|on <plugin>` | Switch a plugin off in this server: its commands go silent (for root too), it no longer sees what happens here, and its scheduled jobs for this server wait until it's on again |
| `!community rules [target]` | Every rule, or the ones that decide about one command or plugin |
| `!community rules allow\|deny <principal> <target>` | Set a rule |
| `!community rules clear <principal\|all> <target>` | Remove one, or all of a target's |
| `!community rules check <@user> <#channel> <command>` | May they use it there, and what decides that |
| `!community config` (`set`, `unset`) | This server's own settings: prefix, time zone, cooldown (not below the bot's), and the plugins' |

- **Target:** a command (`quote add`, or a group, `quote`), or a whole plugin (`plugin:quotes`).
- **Principal:** who (`@user`, `@role`, `everyone`) or where (`#channel`, a category, `everywhere`). By mention, ID,
  or name: `role:Emoters`, `channel:emotes`, `"category:Game Night"`.
- **Who and where are decided separately, and both must pass.** For each, the most specific target with a matching
  rule decides: the subcommand, its group, its plugin. Within a target: user, then role, then everyone (or thread,
  channel, category, everywhere). At the same step, deny wins. No rule: the command's own permissions decide.
- **Allowing a user or role** also lets them past the permissions the command asks for: `allow @Emoters addemote` works
  without *Create emoji & stickers*. You can only allow what you could do yourself in the whole server, and an allow
  covers what the command asked for when you set it: if an update asks for more, set it again.
- Kept out of a channel: the bot says nothing. Not allowed at all: it says so, once a minute.
- A plugin is also off wherever one it needs is off. A **protected** plugin can only be switched off by root, and only
  root changes its settings.

Emotes only in one channel: `!community rules deny everywhere addemote`, then `allow #emotes addemote`. Only some people:
`deny everyone addemote`, then `allow @Emoters addemote`.

## Settings, secrets and the database

- **Bootstrap settings** are read from the environment at startup and can't be changed from chat: the
  token, `BARISTA_INSTANCE`, `BARISTA_DATABASE_URL`, `BARISTA_PLUGINS_DIR`, `BARISTA_CONFIG_DIR`, `BARISTA_PERMISSIONS_FILE`, `BARISTA_SAFE_MODE`,
  `BARISTA_AUTO_INSTALL_LOCAL_DEPS`. See `.env.example`.
  `BARISTA_PREFIX` is the default prefix; the prefix itself is a setting (`core.prefix`; each server can set its own, below).
- **Everything else is a setting in the database**, changed from chat by bot admins (root-only settings by root):

  | Command | What it does |
  |---|---|
  | `!admin config` | Every scope (`core`, and each plugin with settings); ⚠️ marks missing required ones |
  | `!admin config <scope>` | Each setting's value, where it comes from (env / config file / set here / default) and what it does |
  | `!admin config set <scope> <key> <value>` | Store a setting (logged to the log channel) |
  | `!admin config unset <scope> <key>` | Back to its default |

  Core settings: `prefix`, `cooldown`, `punctuation`, `timezone`, `status`, `log_channel`, `debug` (root),
  `help_page_path` (root), `help_url`. Plugins declare their own. A core setting can be pinned in the
  environment as `BARISTA_<KEY>` (`BARISTA_LOG_CHANNEL`, `BARISTA_DEBUG`, ...; not `prefix` and `punctuation`):
  that **wins** over the database, and `!admin config` shows it as "env". Plugins never read the environment. `!admin status` and
  `!root debug` are stored too, so they survive restarts.
- **Plugin config files:** `config/<id>.yaml` (`BARISTA_CONFIG_DIR`), created by the bot the first time it loads
  a plugin with settings, never edited by it afterwards. A plugin's **secrets** go there. Any of its settings
  can be **pinned** there too (uncomment the line): that wins over chat and can't be changed from it.
  `!admin config` shows it as "config file". A plugin with a **required** setting that isn't set (in the file,
  or with `!admin config set`) doesn't load; the reason names the setting and where to set it, and
  `!admin plugins start <id>` loads it once it's set. Changes to the file apply at the plugin's next load.
  When a plugin update changes its settings, the new template is written as `config/<id>.example.yaml`.
- **Secrets** (tokens, passwords) never go in the database or chat. The core's come from the environment, or
  better, a file: any variable `X` can be given as `X_FILE=/path` (how Docker/compose secrets work). A
  plugin's go in its config file, and logins for private plugin repos in `config/git-credentials`.
- **Database:** SQLite by default (`data/barista.db`), which suits small communities; Postgres for large
  ones (`BARISTA_DATABASE_URL=postgres://…`). The schema is portable, so migrations run on both at startup and
  `db:copy` moves data between them (`pnpm db:copy --from <url> --to <url>` in a checkout; in the image,
  `node --import tsx src/db/copy.ts …`, see deploy/README.md). CI runs the tests on both.

## Stored data

What the bot keeps about people, all of it in its database: what plugins store under a user (scores, reminders), their scheduled
jobs and long cooldowns, server rules that name them, the audit log, and who last changed a setting, plugin or rule. It stays
until it's deleted.

- `!root data user <user>` shows what's stored about someone, as counts. `--delete` deletes it after ✅, for good. A mention or an ID;
  an ID also works for an account that's gone. Where they did something (the audit log, a setting they changed), they become
  "deleted user".
- It reports, and leaves, what the bot can't judge: a setting, a plugin's own entry, a config file or `permissions.yaml` that names them.
  Chat messages, the log channel, log files and backups aren't the bot's to delete.
- `!root data plugin <id>` does the same for what a plugin left behind (settings, entries, jobs, servers' rules on it, its commands'
  cooldowns, the approval of its dependencies). Disable the plugin first. Its config file stays, since it can hold secrets.
- `!root data guild` lists the servers the bot left; with an ID, it does the same for one (its settings, entries, jobs, cooldowns
  and rules). Nothing is deleted by itself when the bot leaves, in case it comes back: until then that server's jobs wait. While
  the bot is in a server, its data can't be deleted this way.
- **The audit log is never pruned**: it grows for as long as the bot runs, and deleting a plugin's or a server's data leaves its
  entries. Deleting a user's takes their ID and name out of them.

## Web help page

Set the `help_page_path` setting (e.g. `public/help.html`) and the bot writes a static, self-contained
command list there on startup, built from the plugins it actually loaded. Serve it with any web server and
set `help_url` so `!help` links to it. In the dev container the project folder is `/app`, so
`public/help.html` lands in `./public/` (git-ignored). `!root helppage` rewrites it on demand.

## Plugins

Everything beyond the core is a plugin, and **plugins are opt-in**: only the ones on the allowlist (in the
database) load. They come from three places:

| Source | Where | Path (allowlist entry) |
|---|---|---|
| Built in | `builtin/` in the image, versioned with the core | `builtin/ping`, `builtin/invite` |
| Yours | `BARISTA_PLUGINS_DIR/local/<plugin>`; the bot only ever installs dependencies there (`node_modules`) | `local/<plugin>` |
| Plugin repos | `BARISTA_PLUGINS_DIR/repos/<repo>`: git clones the bot manages | `<repo>/<plugin>` (or `<repo>` for a one-plugin repo) |

As bot root:

| Command | What it does |
|---|---|
| `!root plugins list [running \| waiting \| failed \| stopped \| available] [page]` | Every plugin by state: 🟢 running, ⏳ waiting (for its dependencies to be approved, a setting, another plugin or a restart), 🔴 failed (and why), ⚫ stopped, ⚪ available; 🛡️ marks protected ones. Pages of 10, turned with ⬅️/➡️ |
| `!root plugins info <plugin>` | Details: version, API, settings, dependencies, commands |
| `!root plugins enable <plugin> [--id <id>]` | Opt a plugin in after ✅ (approving its dependencies), and load it **without a restart**. `--id`: run it under another id than it declares (see custom ids below) |
| `!root plugins disable <plugin> [--force]` | Opt it out after ✅ (its data is kept); a running one is stopped in place, no restart (see soft stop below) |
| `!root plugins approve <plugin>` | Approve an enabled plugin's dependencies when it's waiting for that, and load it |
| `!root plugins add <https-url> [branch\|tag] [--name folder]` | Clone a repo and list its plugins, after ✅. **Enables nothing**. Its folder is named `<host>-<owner>-<repo>` (below) unless `--name` gives one |
| `!root plugins update [repo]` | Fetch, show the new commits, which plugins change (with their versions) and changed dependencies, apply after ✅; restarts |
| `!root plugins remove <repo> [--force]` | Delete a repo and disable its plugins (their data is kept), after ✅; running ones are stopped in place, no restart |
| `!root plugins repos` | Managed repos, their commits and plugins |
| `!root plugins id <plugin> [<id> \| --declared]` | Show or change the id it runs under; `--declared` goes back to its own. Lists what stays behind, asks twice, and restarts a running plugin under the new id (no bot restart) |
| `!root plugins protect <plugin>` / `unprotect <plugin>` | Make starting, stopping and configuring it root-only (by its id: kept across disable, enable and re-adds) |

`<plugin>` is a path (`gh-bitrotcafe-baristaplugins/whoami`), the plugin's id (`whoami`) or its folder name.

**The menu.** `!root plugins` and `!admin plugins` on their own open the same menu: pick a plugin with a reaction, see its
details, and act on it. It offers what you may do: admins start and stop, root also enables, disables, protects, approves
dependencies and updates the plugin's repo. Each button runs the typed command, with its checks and its ✅ prompt.

**Root decides what code may run; admins operate it.** Bot admins see every plugin with `!admin plugins list`
(🟢 running, ⏳ waiting and for what, 🔴 failed and why, ⚫ stopped, ⚪ available; 🛡️ protected; `core.plugins_list` = `brief` puts the
available ones on one line) and can:

| Command | What it does |
|---|---|
| `!admin plugins start <plugin>` | Load an enabled plugin that isn't running (stopped, or not loaded earlier), **without a restart**. Every check still applies: dependencies root hasn't approved wait for root |
| `!admin plugins stop <plugin> [--force]` | After ✅, stop it in every guild until it's started again, without a restart (soft stop, below). One that isn't running is just marked stopped |

A stopped plugin stays enabled and isn't loaded at startup; `disable` clears it. A plugin root protected is
root's to start, stop and configure (`!admin config set`/`unset` on its settings) and to switch off in a server; its own commands are
unaffected (a plugin makes one root-only with `requiredRole: 'root'`, even inside an admin group). The crash guard always
*disables* a plugin that keeps crashing the bot, so only root brings it back.

**Custom ids.** A plugin's id names its settings, stored data, config file, `!help` entry, audit source and
protection. Two plugins that declare the same id can't both be enabled, so root can run one under another:
`!root plugins enable <plugin> --id <id>`, or `!root plugins id <plugin> <id>` later. The id stays with the
plugin across disable, re-enable and repo re-adds; `--declared` goes back to its own. Changing it **moves
nothing**: what's stored under the old id stays there (switching back brings it back), and under the new id
the plugin reads whatever is already there, `config/<id>.yaml` included. Protection follows the plugin,
and so do servers' off switches and rules about it. The
change prompt lists all of that, and what settings the plugin would lack, before asking twice. Two copies
of the *same* plugin still clash on their command names.

**Plugins that need other plugins.** A plugin can require others (`root plugins info` shows both directions).
It loads after them and only runs while they do: if one isn't enabled, is stopped, is the wrong version or
didn't load, the plugin waits, saying for what, and loads by itself once that one runs. Stopping, disabling or
removing a plugin stops the ones that need it too (the prompt names them); they come back with it. An admin
can't stop one that a protected plugin needs. `enable` offers to enable what a plugin needs (or start it,
if an admin stopped it) in the same prompt, if it's in a repo already added.

**Soft stop.** `stop`, `disable` and `remove` take a running plugin out without restarting the bot:
1. Its commands and client event listeners are removed at once: nothing new reaches it.
2. It gets **30 s to finish**: its running commands and its `stop` hook are waited for (a sync under way
   completes). `--force` skips this: it's told to drop everything at once (`bot.signal`), and its `stop` gets 2 s.
3. Then `bot.signal` aborts and its `bot` object refuses everything but logging.

The bot can only cut off what goes through it. A plugin's own timers and connections end only if it ends
them (on `bot.signal`, or in `stop`), and leftover code can still use the client it was given (send
messages). Leftover code that touches `bot` is refused, with a warning naming the plugin; restart the bot
to end it. A plugin that didn't finish in time, or whose `stop` threw, can't start again until the bot
restarts, so two copies of its work never run at once. Starting a plugin again runs its code already in
memory: changed code needs a restart, and one whose package.json or dependencies changed won't start
until then. `update` still restarts. A stopped plugin's settings stay editable with `!admin config`.

**Repo folder names** come from the URL: `<host>-<owner>-<repo>`, lower case letters and digits only in each
part (at most 12, 16 and 24 characters). `https://github.com/bitrot-cafe/barista-plugins` becomes
`gh-bitrotcafe-baristaplugins`, so its plugins are `gh-bitrotcafe-baristaplugins/whoami` and so on. github.com,
codeberg.org, gitlab.com, bitbucket.org and git.sr.ht are `gh`, `cb`, `gl`, `bb` and `srht`; another host is
its registrable name (`git.example.com` → `example`; one that would come out as one of those five short names
needs `--name`), an IP address its digits. GitLab subgroups are left out. A name that's
already used is refused: pick another with `--name` (letters, digits, `.`, `_`, `-`; at most 64).

**Repos are disposable.** The database records each repo's URL and the commit root reviewed; on every
start the bot puts the clone back into that state: it re-clones a missing one, **discards local changes**,
and checks out the reviewed commit. Develop in `local/`, never in `repos/`. Folders in `repos/` the bot
doesn't manage are ignored, with a warning.

**Dependencies are never installed without root's approval.** A plugin with dependencies must ship a
`package-lock.json`. Root approves that exact lockfile, with the install scripts allowed to run (on
`enable`, `update`, or a prompt at startup), and is asked again whenever either changes. Installs run with
install scripts off (`npm ci --ignore-scripts`); only packages listed in the plugin's `allowScripts` get
theirs run. Every package must come from an https tarball with an integrity hash (the npm registry) or a
local tarball. Git dependencies, folders (`file:` to one, links, workspaces), an `npm-shrinkwrap.json` and packages
that bring their own are refused, development dependencies included, because npm runs scripts for them, or installs
what root hasn't seen. An enabled plugin
waiting for approval at startup is asked about in the log channel (else by DM to the owner); any bot root
can answer, and ✅ loads it straight away. `BARISTA_AUTO_INSTALL_LOCAL_DEPS=true` skips the question for
`local/` plugins. Approving narrows what runs at install; the dependency's code still runs inside the bot.

**Guardrails:** two enabled plugins claiming the same command (or a core one), or sharing an id, are
**all disabled**, and the clash is reported to the log channel. `BARISTA_DEBUG=true` turns this off (first one
loaded wins).

**Crashes:** a plugin's errors are logged under its name and don't stop the bot: a failing command,
setup or stop hook, and a failing event listener (the other listeners still run). A plugin whose import
and factory take over 30 s isn't loaded; a setup taking over 30 s isn't waited for; each stop gets 2 s at
shutdown (30 s on a soft stop).
An exception nothing catches still restarts the bot, but is first recorded, with the plugin it came from
(from the stack, else from which plugin started the timer or callback). A promise rejection nothing catches is
logged and the bot goes on, but it counts against its plugin like a crash (several within 10 seconds as one).
A plugin blamed for 3 of either within 10 minutes is **disabled** at the next start, if that's within the same 10
minutes (logged, audited; re-enable it once fixed); rejections alone don't cause that start. 3 crashes
that can't be traced to a plugin start the bot in safe mode, for that boot only. A plugin crashing the bot
less often than that (about once every 5 minutes or slower) is never disabled: the logs name it each time.

**Private repos.** A repo that needs a login gets it from `config/git-credentials`, a file you write on the host. One login a line,
for a whole host or for one repo (which goes first):

```
https://<user>:<token>@git.example.org
https://<user>:<token>@github.com/<owner>/<repo>
```

Then add the repo by its plain URL. The file is read each time, so a new token needs no restart, and only that repo's own URL is
ever sent the login. How to make a token that can only read: deploy/README.md.

**Safe mode:** `BARISTA_SAFE_MODE=true` starts the bot with no plugins at all, so one that breaks the bot can be
disabled from chat. Remove it and restart afterwards. Not covered by any of the above, because plugins run
in the bot's process: a plugin stuck in a synchronous loop, one that calls `process.exit`, or one that
runs the bot out of memory. Safe mode is the way out of those.

**Security:** bot root can make the bot run code from any HTTPS repo, and plugins run with the bot's token,
its secrets and its database. Give root only to people who already have access to the host. Every add,
update, enable, disable, dependency approval, remove and restart is posted to the log channel and recorded
in the audit log.

### Writing a plugin

A plugin is a folder with a `package.json` that has a `"barista"` object, and an `index.ts`. Start from
[`examples/plugins/whoami`](examples/plugins/whoami) (copy it to `plugins/local/whoami` and
`!root plugins enable local/whoami`).

**package.json** says what the plugin is, so the bot can list and check it without running it:

```json
{
  "name": "barista-plugin-cool",
  "version": "1.0.0",
  "type": "module",
  "description": "Does cool things.",
  "author": "JohnPluginman",
  "repository": "https://example.com/cool-plugin",
  "barista": {
    "api": "0.6",
    "fluxer": "3",
    "id": "cool",
    "title": "Cool Plugin",
    "roles": ["cool-host"],
    "cooldown": 10,
    "config": { "channel": { "type": "id", "description": "Where to be cool.", "perGuild": true } },
    "requires": { "economy": "^1.2" },
    "allowScripts": []
  }
}
```

- `api` and `fluxer` (both required): the bot API version and the fluxer.js versions (a semver range) the
  plugin works with. See "Plugin API versions" below.
- `id` (required): lower case letters, digits, `-`. It names the plugin's settings, data and config file
  (`config/<id>.yaml`, secrets included), so keep it stable; a local dev copy and the published copy share
  them. A different plugin with the same id, enabled later, gets them too. Root can run a plugin under
  another id (custom ids, below): name yours in messages with `bot.id`, never hard-coded.
- `title`: display name (default: the id). `roles`: bot roles its commands use, so permissions.yaml can
  be checked for typos. `cooldown`: the default for its commands.
- `config`: its settings, `{ key: { type, description, default?, required?, secret?, pattern?,
  perGuild?, restart?, rootOnly? } }` (types: string, number, boolean, id, url, timezone; a description is one line,
  at most 300 characters). They become `!admin config <id>`. Plugins don't read environment variables, so
  there's no `env`. Mark tokens and passwords `secret: true`: they're only ever read from the plugin's
  config file, never stored in the database or shown. `required: true`: the plugin doesn't load without a
  value (not with `perGuild`).
- `requireOneOf`: groups of settings of which at least one must be set, e.g. `[["lastfm_key", "listenbrainz_key"]]`.
- `requires`: other plugins it uses, by the id they declare, with the versions it works with (a semver range).
  Leave it out unless it uses one. See "Using another plugin" below.
- `allowScripts`: dependencies whose install scripts may run. Leave it out unless one really needs it.

**index.ts** default-exports a **factory**; the bot calls it with `bot`, its helper API. A plugin imports
only **types** from the bot (`import type`, erased at runtime), so it works from any folder:

```ts
import type { PluginFactory } from 'barista';

const plugin: PluginFactory = (bot) => ({
  commands: [
    {
      name: 'cool',
      description: 'Does a cool thing.',
      usage: '[thing]', // optional, shown by !help
      aliases: ['c'], // optional: other names (!c); they clash like names, and work on subcommands too
      botPermissions: ['AddReactions'], // checked before running, and added to the invite link
      userPermissions: [], // the caller must have these (implies server-only)
      requiredRole: undefined, // optional: a bot role; 'admin'/'root' mount it as !admin cool / !root cool
      cooldown: 30, // optional: seconds per user, or { seconds, per: 'user' | 'guild' | 'bot' }, or a list
      run: async (ctx) => {
        if (!ctx.rest) return ctx.usage(); // replies with the usage line; this use isn't charged to the cooldown
        const where = bot.config.get('channel', ctx.guildId ?? undefined);
        return ctx.reply(`cool ${ctx.rest}${where ? ` (in <#${where}>)` : ''}`);
      },
    },
  ],
  setup: ({ client }) => bot.log.info(`connected as ${client.user?.username}`), // optional: once connected (or when loaded later)
  stop: () => {}, // optional: "finish up" when it stops (soft stop: up to 30 s; shutdown: 2 s, after bot.signal)
});

export default plugin;
```

- **`bot`** gives `fluxer` (the `@fluxerjs/core` library, the same instance the bot uses), `config`,
  `store`, `log`, `signal`, `audit`, `prefixFor(guildId)`, `inviteUrl(client)`, `hasRole`, `rolesOf`, `canActOn`
  (immunity: check it before acting on a user), `hasStaffFlag`, `permissionLabel`, `permissionsIn` and
  `resolveLimit` (an instance limit for a guild, from `client.fetchInstance()`). The full list is the `BotAPI` type in `src/plugin.ts`. Settings are readable in the factory too.
- **`ctx`** (what `run` gets, the `CommandContext` type in `src/plugin.ts`):
  - what was typed: `options` (the typed options, below), `args` (the words after the command), `rest` (the
    same text, spacing kept), `prefix` (this guild's), `invokedAs` (the command path as typed, aliases
    included);
  - who and where: `user`, `guildId` (null in DMs), `isDM`, `channelId`, `client`, `guild()` and
    `member()` (looked up once per run, shared with the bot's own access check), `attachments`;
  - answering: `reply(...)` (returns the message sent, to edit it or add reactions), `dm(...)`,
    `react(emoji)`, `typing()`. `reply` and `dm` reject like the fluxer.js calls they wrap: a DM fails when
    the user doesn't accept DMs from the bot, so catch it and say so (see the built-in invite plugin);
  - `usage(note?)` (reply with the standard usage line for bad input) and `refund()` (nothing happened, for
    a reason you've told the user). A use is charged against the cooldown only when it finishes without
    either and without throwing;
  - menus: `menu()`, `confirm(...)`, `choose(...)`, `ask(...)` and `paginate(...)` (below);
  - `signal` (aborted when the plugin is stopped and its time is up; it belongs to this run, so once the
    command returns it never fires, and work meant to outlive the command uses `bot.signal`) and `message`
    (the invoking message, for anything else; it can be null, so check it).
- **Menus:** questions answered with reactions, by whoever ran the command. A menu is one message going
  through steps; each step shows its reactions and a hint line, and waits:
  ```ts
  const menu = ctx.menu();
  const emote = await menu.choose(results, { title: 'Results', render: (e) => e.name }); // 1️⃣–5️⃣, ⬅️ ➡️
  if (emote === null) return; // cancelled, timed out or stopped: the message already says so
  const action = await menu.buttons(preview(emote), [
    { emoji: '✅', label: 'add', value: 'add' },
    { emoji: '✏️', label: 'rename', value: 'rename' },
  ]);
  if (action === 'rename') {
    const name = await menu.ask("The emote's new name?", { // answered by replying to the menu
      validate: (t) => (/^\w{2,32}$/.test(t) ? undefined : `"${t}" isn't a valid name.`),
    });
    if (name === null) return;
  }
  await menu.done(`Added ${emote.name}.`);
  ```
  - Steps: `confirm` (✅ / ❌: true or false), `buttons` (your reactions: the picked one's `value`),
    `choose` (a numbered list, 5 a page by default, at most 10: the item), `ask` (text: the caller **replies
    to the menu's message**; nothing else typed in the channel is read), `status` (a "Preparing…" line
    between steps), `done` (the final content). `choose` takes `render` (a line per item, in the bot's
    embed) or `page` (your own look for a page, given each item's number reaction).
    One-step versions are on `ctx`: `ctx.confirm`, `ctx.choose`, `ctx.ask`. `ctx.paginate(pages)` posts
    pages turned with ⬅️ ➡️ and doesn't wait.
  - ❌ cancels at every step. Two idle minutes end a menu (`timeout`, at most 15 min), and so does the
    plugin stopping. Then every step returns null (or false) at once, so `if (x === null) return` is always
    right; `menu.ended` says why. A menu still open when the command returns is ended.
  - Menus need Add Reactions: list `AddReactions` in `botPermissions`. Without it, the menu says it can't be
    answered and ends. With Manage messages, the bot takes the caller's presses off so a button can be
    pressed again.
  - Anything else with reactions (reaction roles, a poll): `bot.onReactions(message, press)` and
    `bot.sameEmoji`.
- **Scheduled jobs:** work that has to happen later, and still happen after a restart (a reminder, a
  nightly draw). Handlers are code, declared like commands; jobs are data, stored by the bot:
  ```ts
  const plugin: PluginFactory = (bot) => ({
    commands: [remind],
    jobs: {
      remind: async (job, { client }) => {
        const { channelId, text } = job.payload as { channelId: string; text: string };
        await client.channels.send(channelId, `Reminder: ${text}`);
      },
    },
  });
  // In a command:
  await bot.jobs.schedule('remind', {
    in: 3 * 86_400_000,
    payload: { channelId: ctx.channelId, text },
    maxLate: 3_600_000, // still worth sending within the hour; later, it's skipped
    ifInterrupted: 'rerun', // cut off by a crash: run it again at the next start
  });
  ```
  - When: exactly one of `at` (a time), `in` (ms, at least 5 s; shorter waits don't need to survive a
    restart, use a timer), `every` (ms, at least 60 s) or `cron` (`0 20 * * *`, read in `timezone`, else the
    guild's `core.timezone`, else the bot-wide one, UTC by default).
  - `maxLate` and `ifInterrupted` are required: every job says what being late (`0`: never; `Infinity`:
    however late, `job.late` says how late; under 1 s doesn't count) and being cut off by a crash, a stop or
    a shutdown (`rerun` or `skip`) mean for it. After 3 runs cut off by crashes the bot gives up on a job
    (kept, `gaveUp` in `get`, shown in `!admin jobs`). A handler that throws is logged and not retried.
  - Schedule from `setup` or a command, not in the factory (handlers aren't attached yet). Scheduling under
    an existing key replaces the job and restarts its clock, so a daily job scheduled in `setup` on every
    start would keep moving. Check first, or use `cron`:
    ```ts
    setup: async () => {
      const daily = await bot.jobs.get('daily');
      if (!daily || daily.gaveUp)
        await bot.jobs.schedule('draw', { key: 'daily', cron: '0 20 * * *', maxLate: 3_600_000, ifInterrupted: 'skip' });
    },
    ```
  - A repeating job runs at most once for any gap (downtime, the plugin stopped), then at its next slot.
  - `key` (unique in the plugin) replaces an existing job; `bot.jobs.cancel(key)`, `get(key)`, `list(prefix)`.
    `guildId` names the guild a job is about, and `userId` the user: set it if the run stores something about them, so
    deleting their data cancels it. `payload` is JSON, up to 16 KB.
  - At most 4 of a plugin's jobs run at once (the rest wait, in due order), and a plugin has at most 10,000.
    Jobs run as the plugin: a soft stop waits for them, and a stopped plugin's jobs wait for it. They're
    stored under its id. `!admin jobs` lists them (never their payloads).
- **Typed options:** declare `options` on a command and the bot parses and checks the input before `run`,
  so the command gets values, not words. Declare it with `bot.command({...})` and TypeScript knows the
  types of `ctx.options`:
  ```ts
  const give = bot.command({
    name: 'give',
    description: 'Give someone points.',
    options: [
      { name: 'user', type: 'member', description: 'Who gets them' },
      { name: 'amount', type: 'int', min: 1, max: 1000, default: 10 },
      { name: 'reason', type: 'string', rest: true, required: false },
    ],
    run: async (ctx) => ctx.reply(`${ctx.options.amount} to ${ctx.options.user.displayName}`), // amount: number
  });
  ```
  - Types: `string` (a word or `"quoted text"`), `int`, `number`, `bool` (yes/no, on/off, true/false),
    `user` (mention or ID), `member`, `channel` and `role` (in this guild: mention, ID or name; a command with
    one is guild-only). A `channel` can be any channel in the guild (a category, a voice channel, one the
    caller can't see): check its type and the caller's permissions (`bot.permissionsIn`) before using it.
  - Modifiers: `required` (default true, unless there's a `default`), `default`, `choices`, `min`/`max`
    (a number's value, a string's length), `rest` (the last string option: the rest of the text as typed),
    `description` (shown by `!help <command>`).
  - Users give them in order, or by name anywhere before a `rest` value: `!give @bob --reason thanks`
    (amount: its default). A named `bool` is a switch: `--dry` is true and never takes a value (false is
    given by position, `no`). A `rest` value that itself starts with `--word` has to be named
    (`--reason --help me`), or it's read as an option. Phone punctuation (`—dry`, curly quotes)
    is caught and, by setting `core.punctuation`, offered corrected (`ask`, the default), corrected (`fix`)
    or refused (`refuse`).
  - Wrong input gets one line and the usage line, from the bot, and isn't charged to the cooldown. The
    usage line is generated from the options unless you set `usage`. A mistake in the declaration (a
    required option after an optional one, a `default` of the wrong type, ...) keeps the plugin from
    loading, with the reason. A command with options can't have subcommands.
- **`setup`** gets `{ client }`. Whatever it starts (timers, listeners on anything but the client,
  connections) must end when `bot.signal` aborts, or in `stop`.
- **Your plugin can be stopped and started again while the bot runs** (soft stop, above). Your factory and
  `setup` then run again on the module already in memory: keep state inside the factory, not at module
  level (or reset it in `setup`). `stop` is "finish up": on a soft stop it may await work in progress for up
  to 30 s before `bot.signal` ("out of time") aborts. Stay safe when interrupted anyway. Your client
  listeners are taken off before `stop` runs, so a command of yours still waiting for a reaction or reply
  won't get one: cancel such waits in `stop`, or the stop runs out of time and needs a restart.
- **An async client listener must return its promise:** `client.on(event, (m) => onMessage(m))`, not
  `(m) => void onMessage(m)` or a call whose promise is dropped. Otherwise a stop can't wait for it.
- **Don't import runtime values from `@fluxerjs/core` or the bot.** Use `bot.fluxer.*` and `bot.*`.
  `import type` is fine. Don't read `process.env`: declare a setting.
- **Files:** never write into your plugin's folder (repo clones are reset on every start, and `builtin/` is
  read-only). Use `os.tmpdir()` for scratch files, `bot.store` for state, and attachments for anything
  you post.
- **Storage:** `bot.store` (`get`, `set`, `delete`, `list(prefix)`) is a private key/value store (JSON
  values), backed by the bot's database. `bot.store.guild(guildId)` and `.user(userId)` narrow it.
  `listUsers(prefix)` reads a key from every user at once (for a leaderboard): `bot.store.guild(g).listUsers('score:')`
  returns `{ userId, key, value }` for each user's entries in that guild.
- **Storing something about a user:** keep it under `.user(userId)` (or in a job with their `userId`), not in a key or value of
  your own. That's how `!root data user` finds and deletes it.
- **Servers decide who uses your commands** (`!community`). Declare what a command needs in `userPermissions` rather than
  checking by hand: a server's allow can't lift a check it can't see. Where a server has your plugin off, its commands
  and that server's events don't reach it (you still hear the bot join and leave servers), and jobs with a `guildId`
  wait. In your own timers, ask `bot.isEnabledIn(guildId)`. Rules on who and where never filter events.
- **Dependencies:** list them in `package.json` and commit a `package-lock.json` (npm 7+). Installing
  replaces the folder's `node_modules`, including one you made yourself in `local/`.
- **Using another plugin:** the provider returns `exports`, functions by name; a plugin that `requires` it calls
  them through `bot.plugin(id)`:
  ```ts
  // economy/index.ts: export the type of what you offer
  export type EconomyApi = { balance(user: string): Promise<number>; pay(user: string, coins: number): Promise<void> };
  const plugin: PluginFactory = (bot) => ({ commands: [], exports: { balance, pay } satisfies EconomyApi });

  // casino/index.ts, with "requires": { "economy": "^1.2" } in its package.json
  import type { EconomyApi } from '../economy/index.js'; // in another repo: copy the type
  await bot.plugin<EconomyApi>('economy').pay(ctx.user.id, 50);
  ```
  - The provider is there for as long as your plugin runs. Call it from `setup` on, not in the factory. Your
    `stop` can still call it, at shutdown too.
  - A call always returns a promise, runs as the provider (its errors and crashes are its own; a throw rejects
    your promise), and is waited for when the provider stops.
  - Catch the errors you expect (`pay` with too few coins). One you don't catch is logged under the provider,
    since it was thrown there.
  - Exchange data only. Functions can't be passed or returned, and an object is shared, not copied, so don't
    keep changing one you handed over. `ctx.signal` isn't passed on: a function that can be slow should take
    an `AbortSignal` argument.
  - The version checked is the provider's `version`: raise its major when a function changes or goes away.
  - Plugins can't require each other in a circle.
- **Command names must be unique** across everything the bot loads (see the guardrails above).
- **Type-checking in a plugin repo:** map `barista` to this repo's `src/plugin.ts` and add `@fluxerjs/core`
  as a dev dependency. See barista-plugins' `tsconfig.json`.

### Plugin API versions

The plugin API (the `bot` object and the plugin format) is versioned with the bot itself: its version is
the bot's `major.minor`, currently **0.14** (`src/version.ts` reads it from `package.json`). From 1.0 on,
a minor release only adds to the API and a new major may break plugins. **While the bot is on 0.x,
anything can change in any minor release**: plugins are best effort and may need updating. 0.4 changed
the plugin format (metadata moved into package.json), so 0.3 plugins don't load until updated. 0.5
replaced `bot.limits` with `bot.resolveLimit`, and took the bot-set `origin` and `requiredRoles` off
`Command`. 0.6 gave commands a context (`run(ctx)` instead of `run(message, args, rest, ctx)`), reduced
`setup`'s argument to `{ client }`, added `bot.signal`, and made the `fluxer` range required; 0.6.1 added
typed options (`options`, `ctx.options`, `bot.command`). 0.7 added menus (`ctx.menu` and the one-step
versions, `bot.onReactions`, `bot.sameEmoji`) and made `ctx.signal` belong to its run. 0.8 added scheduled jobs (`jobs` on a plugin, `bot.jobs`), `store.listUsers` and the
`timezone` setting type. 0.9 added plugins using other plugins (`requires`, `exports`, `bot.plugin`) and
`bot.isEnabledIn`. 0.13 added `userId` to scheduled jobs. 0.14 dropped `bot.apiVersion`.

**fluxer.js is a second version, declared separately.** The bot's version covers what the bot owns: the
context's fields and functions, `bot.*`, the package.json fields, settings and storage. The objects plugins
get from fluxer.js (`ctx.user`, `ctx.guild()`, the message `reply` returns, `bot.fluxer` itself) follow
fluxer.js's own versions. So a plugin declares both: `"api": "0.9"` and `"fluxer": "3"`, a semver range
(`"3"`, `"3 || 4"`, `">=3.4 <5"`) matched against the fluxer.js the bot runs (`!about` shows it).

When the bot moves to a new fluxer.js major, that's a bot **minor** release: plugins whose range doesn't
include it aren't loaded until their author widens the range (after checking the plugin against it). A bot
major only happens when the bot's own API breaks. The bot adopts fluxer.js majors on its own schedule, and
may skip one: each adoption costs plugin authors a check.

`"api": "0.6"` means "0.6 or later, within 0.x". The bot checks both **before running any of the plugin's
code**:

| Plugin declares | Result |
|---|---|
| A compatible API version (same major, minor ≤ the bot's) and a `fluxer` range including the bot's | loads |
| An incompatible or missing API version, or a missing `fluxer` range, or one excluding the bot's fluxer.js | **not loaded**; shown with the reason in `!root plugins list`. `BARISTA_DEBUG=true` loads it anyway, with a warning. |
| A malformed `api` or `fluxer` (not `major.minor`; not a semver range, or over 64 characters) | **can't be enabled** (a problem with its package.json, like a missing id) |

Both are required: a plugin that doesn't say what it was written for can't be checked. If the bot can't
read its own fluxer.js version, no plugin loads (the log says why).

`!root plugins add`, `update` and `enable` show each plugin's compatibility (✅ API version and fluxer.js
range, ⛔ won't load) **before** you confirm; `info` shows both as ✅ / ⚠️ / ❌
next to the bot's versions.

## Development vs production bots

Run development on its own Fluxer application, so testing never touches the real bot:

| | Production (Barista) | Development (Bartender) |
|---|---|---|
| Runs from | a pinned release image (`deploy/`) | the **`:edge`** image (every push to `main`), or this checkout (`podman compose up`) for hot reload |
| Token | its own application | a separate application |
| Prefix | `!` | `??` (`BARISTA_PREFIX=??`), so it can share guilds without answering the same commands |
| Guilds | the real ones | a dev guild, plus real ones for realistic tests |
| Plugins | bot-managed repos (`gh-bitrotcafe-baristaplugins`) | bot-managed repos, plus `plugins/local/` for work in progress |
| Log channel | the ops channel | a channel in the dev guild |

Separate tokens mean both can run at the same time. Plugins are developed in their own checkout,
next to this one (`../barista-plugins`); push, then `??root plugins update` on Bartender to try a change.

## Production

The `prod` image (`ghcr.io/bitrot-cafe/barista:<version>`, published by CI on version tags) is a plain OCI
image that ships the core, tsx and git. Built-in plugins (`builtin/`) are baked in; everything else lives in the
writable `/app/plugins/local` and `/app/plugins/repos` mounts. See [deploy/README.md](deploy/README.md) for the compose setup.

## License

GPL-3.0. See [LICENSE](LICENSE).
