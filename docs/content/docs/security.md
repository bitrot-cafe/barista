---
title: Security and data
description: What you're trusting, where secrets live, and what's stored about people.
weight: 3
---

## What you're trusting

**A plugin can do anything the bot can.** Plugins run in the bot's process, with its token, its database and its files. There's no
sandbox, and no list of permissions that a plugin asks for. Treat adding one like installing any other software on the host.

What the bot does is make sure that nothing runs without a deliberate choice:

- Adding a repo runs nothing. Root enables plugins one at a time.
- The bot remembers the exact commit that root agreed to, and goes back to it at every start. A repo that changes afterwards
  has no effect until root applies the update, after seeing the list of new commits.
- A plugin's npm packages are installed only after root approves its exact lockfile, and again whenever that changes.
- Install scripts are off, except for packages that the plugin names and root approves.
- Every package has to come from an https address with an integrity hash, or be a file that ships with the plugin. Packages from
  git or from a folder are refused, because npm would run their scripts.

These steps help you see what changes. They don't check whether the code is safe, so read it, or trust its author.

## Who can do what

| | Can | Can't |
|---|---|---|
| **Root** | Add and run code, restart the bot, delete stored data. In effect, access to the host | |
| **Bot admin** | Change settings, start and stop enabled plugins, read the audit log | Install or enable plugins, change root-only settings, touch protected plugins |
| **Server manager** | Switch plugins off, set rules and settings, in their own server | Affect other servers, or grant what they aren't allowed to do themselves |

- Root and admin come from `permissions.yaml` on the host. Mounted read-only, not even the bot can change it.
- The owner of the bot's application is always root. Protect that account.
- An admin can't use the bot against root. Plugins that act on people can apply the same rule.

## Secrets

| Secret | Where it goes |
|---|---|
| Bot token, database password | The environment, or better, a file: any variable `X` can be given as `X_FILE` |
| A plugin's passwords and keys | `config/<plugin id>.yaml`, which the bot creates readable only by its own user |
| Logins for private plugin repos | `config/git-credentials` |

Secrets don't go in the database, and settings marked secret can't be set or shown in chat. Every plugin can still read these files.

## Network

The bot opens no ports. The core connects to:

- your Fluxer instance;
- your database, if it's Postgres;
- the git hosts of your plugin repos, and the npm registry when it installs a plugin's packages.

There's no telemetry. Plugins connect to whatever they need, so check each one.

## What it stores about people

All of it is in your database:

- what plugins store about a user, such as scores or reminders;
- jobs scheduled for them, long cooldowns, and server rules that name them;
- the audit log, with who made each administrative change;
- who last changed a setting, plugin or rule.

The core looks at each message for its prefix and doesn't store messages. The text of a command that fails is logged only in debug mode.
Plugins can read every message in the channels the bot can see, and may store what they like. The database isn't encrypted by
the bot.

### Showing and deleting it

| Command | What it covers |
|---|---|
| `!root data user <user>` | One person, by mention or ID, also when their account is gone |
| `!root data plugin <id>` | What a disabled or removed plugin left behind |
| `!root data guild [id]` | The servers the bot has left, or what's stored for one |

They show counts. Add `--delete` to delete, after a confirmation. It can't be undone.

- Deleting a user's data also takes their name and ID out of the audit log.
- The bot tells you what it left alone, such as a setting or config file that names the person.
- It can't reach chat messages, log files or your backups. Deleted data is still in older backups.
- **Nothing expires by itself.** The audit log grows for as long as the bot runs, and a server's data stays after the bot leaves, in
  case it comes back.

A plugin's data is only found this way if the plugin stores it under the user, as the
[plugin guide](writing-plugins.md#storage) asks. Data that a plugin keeps outside the bot isn't covered.
