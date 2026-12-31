---
title: Barista
description: A self-hosted framework for Fluxer bots.
hero:
  title: A bot you can build on
  text: >-
    Barista is a self-hosted framework for [Fluxer](https://fluxer.app) bots. Run it in one container, add the plugins you want, and
    write the ones nobody has made yet.
paths:
  - title: Host it
    text: >-
      One container and a database file. Install, stop and update plugins from chat, and see who changed what. A plugin that keeps
      crashing gets switched off before it takes the bot down for good.
    link: docs/getting-started
    label: Get it running
  - title: Hand it over
    text: >-
      Every server picks its own prefix, plugins and settings. Its managers decide who may use which command, and in which channels,
      without asking you.
    link: docs/operating
    label: See what servers control
  - title: Extend it
    text: >-
      Plugins are plain TypeScript, with no build step. Typed options, menus, storage and scheduled jobs are there when you need them.
    link: docs/writing-plugins
    label: Write a plugin
code:
  title: Write the fun part
  text: >-
    This is a whole command. The bot reads the options, turns down a 1000-sided die, lists `!roll` in the help, and keeps people from
    spamming it. Servers can already decide who gets to roll, and where.
  source: |
    import type { PluginFactory } from 'barista';

    const plugin: PluginFactory = (bot) => ({
      commands: [
        bot.command({
          name: 'roll',
          description: 'Roll a die.',
          options: [
            { name: 'sides', type: 'int', min: 2, max: 100, default: 6 },
          ],
          run: async (ctx) => {
            const n = 1 + Math.floor(Math.random() * ctx.options.sides);
            return ctx.reply(`You rolled a ${n}.`);
          },
        }),
      ],
    });

    export default plugin;
core:
  title: Small on purpose
  text: |
    Barista isn't trying to be every bot at once. The core takes care of what every bot needs and nobody enjoys building: permissions,
    settings, storage, scheduling and safe updates. What it does for your community is up to the plugins you pick.

    You choose those deliberately. Plugins run as part of the bot, so nothing loads until you've enabled it, and updates wait until
    you've seen what changed. [How that works](docs/security).
facts:
  - [Runs on, "Docker or Podman, on 64-bit PCs and ARM boards such as a Raspberry Pi"]
  - [Needs, "About 70 MB of memory for a small bot, and 250 MB of disk"]
  - [Stores data in, "SQLite, or Postgres when you outgrow it"]
  - [Network, "Outgoing connections only, so there are no ports to open"]
  - [Managed from, "Chat, and a few files on the host"]
  - [Plugin API, "Stable: only a new major version can break plugins"]
  - [License, "GPL-3.0"]
---
