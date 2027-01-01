---
title: Running your bot
description: Roles, plugins, settings, updates, backups, and what to do when something breaks.
weight: 2
---

This guide writes `!` for the prefix. Yours may differ, and mentioning the bot always works: `@Barista help`.

`!admin`, `!root` and `!community` answer with embeds, so the bot needs **Embed links** where you use them. `!admin` and `!root` also
work in a direct message.

## Roles

`permissions.yaml` says who runs the bot. Mount it read-only at `/app/permissions.yaml`:

```yaml
roles:
  root:
    users: ["1234567890123456789"]
  admin:
    users: ["2345678901234567890"]
```

- **Root** installs code, restarts the bot and deletes stored data. Give it only to people who already have access to the host.
- **Admin** changes settings, and starts and stops plugins. It gives no extra powers inside a server.
- The owner of the bot's application is always root, also without this file.
- On your own instance, `staff: true` under a role gives it to everyone with the Staff badge. Don't use that on fluxer.app.
- Plugins can define roles of their own, which go in the same file.

Quote the IDs, and restart the bot after a change. A mistake in the file stops the bot from starting, and the log says why.

## Plugins

`!root plugins` and `!admin plugins` open a menu: pick a plugin, see its details, act on it. The same as typed commands:

| Root | What it does |
|---|---|
| `!root plugins add <https-url> [branch or tag]` | Download a repo and list its plugins. Enables nothing |
| `!root plugins enable <plugin>` | Approve its packages, and any plugins it needs, and start it |
| `!root plugins disable <plugin>` | Turn it off. Its data is kept |
| `!root plugins update [repo]` | Show new commits, apply them after ✅, and restart |
| `!root plugins remove <repo>` | Remove a repo and disable its plugins. Their data is kept |
| `!root plugins repos` | The repos you've added |
| `!root plugins list [state]` | Every plugin and its state |
| `!root plugins info <plugin>` | Version, settings, packages and commands of one plugin |
| `!root plugins approve <plugin>` | Approve packages that an enabled plugin is waiting for |
| `!root plugins protect <plugin>` | Only root can start, stop or configure it |
| `!root plugins unprotect <plugin>` | Admins can again |
| `!root plugins id <plugin> <new id>` | Run it under another id, when two plugins have the same one |

| Admins | What it does |
|---|---|
| `!admin plugins list` | Every plugin and its state |
| `!admin plugins stop <plugin>` | Stop it everywhere, until someone starts it |
| `!admin plugins start <plugin>` | Start it again |

**Stopping doesn't need a restart.** The plugin takes no new commands and has up to 30 seconds to finish. `--force` cuts it off at
once. If it doesn't finish cleanly, it can't start again until the bot restarts. Plugins that need it stop with it.

**Stopped or disabled?** Admins can start a *stopped* plugin again. Only root can bring back a *disabled* one.

**Changing an id moves nothing.** Settings and data stay under the old id, and are there again if you switch back.

### States

| State | Meaning |
|---|---|
| 🟢 running | Working |
| ⏳ waiting | It needs a setting, another plugin, root's approval or a restart. The list says which |
| 🔴 failed | It couldn't start. The list says why |
| ⚫ stopped | Someone stopped it, and it stays stopped after a restart |
| ⚪ available | Downloaded, not enabled |

### Private repos

Put a login in `config/git-credentials`, then add the repo by its plain address:

```text
https://<user>:<token>@git.example.org
https://<user>:<token>@github.com/<owner>/<repo>
```

Use a token that can only read.
[Deploying Barista](https://github.com/bitrot-cafe/barista/blob/main/deploy/README.md#private-plugin-repos) shows how to make one on
each host.

## Settings

| Command | What it does |
|---|---|
| `!admin config` | Everything that has settings. ⚠️ marks a required one that isn't set |
| `!admin config <scope>` | One scope: `core`, or a plugin's id |
| `!admin config set <scope> <key> <value>` | Change a setting |
| `!admin config unset <scope> <key>` | Back to the default |

The core's settings:

| Key | What it does |
|---|---|
| `prefix` | The prefix, where a server hasn't picked its own |
| `cooldown` | Seconds between uses of a command, per person, unless the command sets its own. Admins and root don't wait |
| `timezone` | The time zone for scheduled jobs, where a server hasn't picked its own |
| `punctuation` | What to do when a phone turned `--` into a dash or changed the quotes: `ask`, `fix` or `refuse` |
| `status` | The bot's status text. `!admin status <text>` is a shortcut, and `!admin status reset` goes back |
| `log_channel` | Where notices, warnings and errors go |
| `plugins_list` | `brief` puts available plugins on one line in `!admin plugins list` |
| `help_page_path` | Where to write the web command list, such as `public/help.html`. Root only |
| `help_url` | The public address of that page. `!help` links to it |
| `debug` | Debug mode. Root only |

**Pinning.** To fix a value so chat can't change it, set a core setting in the environment as `BARISTA_<KEY>`, such as
`BARISTA_LOG_CHANNEL`. `prefix`, `punctuation` and `plugins_list` can't be pinned: `BARISTA_PREFIX` is only the default. For a plugin,
use its config file.

**Plugin config files.** The bot writes `config/<plugin id>.yaml` when it first loads a plugin that has settings, with a comment for
each one. Secrets can only go there. After filling it in, use `!admin plugins start <plugin>`.

## What each server controls

People with **Manage community** run the bot in their own server with `!community` (or `!server`). You don't have to do anything for
that, but it's good to know what they can change.

| Command | What it does |
|---|---|
| `!community plugins` | The plugins here, on or off |
| `!community plugins off <plugin>` | Switch one off here |
| `!community plugins on <plugin>` | Switch it back on |
| `!community rules [command]` | The rules here, or the ones about one command |
| `!community rules allow <who or where> <command>` | Allow a user, role, channel or category |
| `!community rules deny <who or where> <command>` | Deny one |
| `!community rules clear <who or where> <command>` | Remove a rule. `all` removes every rule on that command |
| `!community rules check <user> <channel> <command>` | May they use it there, and why |
| `!community config` | This server's settings |
| `!community config set <scope> <key> <value>` | Change one, such as `core prefix ?` |
| `!community config unset <scope> <key>` | Back to yours |

For example, to keep a command in one channel, and for one role:

```text
!community rules deny everywhere addemote
!community rules allow #emotes addemote
!community rules deny everyone addemote
!community rules allow @Emoters addemote
```

- *Who* and *where* are decided separately, and both have to pass. The most specific rule wins, and a tie is a deny.
- `plugin:addemote` instead of a command covers the whole plugin.
- Allowing a user or role also lifts the server permission that the command asks for. Managers can only do that with permissions
  they have themselves.
- Rules never apply to `!admin`, `!root` or `!community`, or to root.
- Servers can't shorten the cooldown below yours, and can't switch a protected plugin.

## Keeping an eye on it

| Command | What it does |
|---|---|
| `!about` | Version, uptime, number of servers and plugins |
| `!admin audit` | The newest 100 changes: who, what, when, where |
| `!admin jobs [plugin]` | What plugins have scheduled, and anything that got stuck |

When a command fails, the user sees a short **ref**. Search the log channel or the console log for it to find the full error and the
plugin it came from.

There's no health endpoint. To notice an outage, watch the container, or the bot's presence in Fluxer.

## Backups

Back up two things, together:

1. **The database:** `data/barista.db`, copied while the bot is stopped, or a dump of your Postgres database.
2. **`config/`:** it holds plugin secrets, so protect the backup.

Keep a copy of `compose.yaml`, `permissions.yaml` and your secret files too, and of `plugins/local/` if you write your own plugins.
`plugins/repos/` doesn't need one: the bot downloads those again.

## Updating the bot

1. Read the [release notes](https://github.com/bitrot-cafe/barista/releases). Minor releases keep your plugins working. Before a new major
   version, check that they support it.
2. Make a backup. The database is upgraded at startup, and there's no way back except the backup.
3. Set the version in `compose.yaml`, such as `barista:1.0.0-rc2`. Pinning one means you decide when to upgrade. Then run the
   commands below.
4. Check `!root plugins list`. A plugin that doesn't fit the new version isn't loaded, and the list says so.

{{< engines >}}

{{< engine docker >}}
```sh
docker compose pull
docker compose up -d
```
{{< /engine >}}

{{< engine podman >}}
```sh
podman-compose pull
podman-compose down
podman-compose up -d
```
{{< /engine >}}

Plugins update separately, with `!root plugins update`.

## When something breaks

| What happens | What to do |
|---|---|
| **A plugin misbehaves** | `!admin plugins stop <plugin>`, with `--force` if it hangs |
| **A plugin crashes the bot** 3 times in 10 minutes | The bot disables it and logs it. Root enables it again once it's fixed |
| **The bot keeps crashing,** and can't tell why | It starts once in *safe mode*, without plugins. Disable the one you suspect |
| **The bot hangs or won't start** | Set `BARISTA_SAFE_MODE=true` in its environment and start it. `!root plugins disable <plugin>`, then remove the setting and restart |

The bot can't catch everything. A plugin stuck in an endless loop, or one that uses up all memory, takes the whole bot with it. Safe
mode is the way out of those.

| Command | What it does |
|---|---|
| `!root restart` | Restart the bot |
| `!root debug on` | Log more, and show error details in replies. It also turns off the checks that keep clashing or incompatible plugins from loading, so turn it `off` again afterwards |
| `!root helppage` | Write the web command list again |
