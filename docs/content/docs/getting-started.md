---
title: Getting started
description: A running bot with SQLite, and your first plugin.
weight: 1
---

This sets up a bot with SQLite, which suits most communities. For Postgres, another user ID or an existing
database server, see [Deploying Barista](https://github.com/bitrot-cafe/barista/blob/main/deploy/README.md).

You need a Fluxer account, and a Linux machine with Docker and Compose, or Podman and `podman-compose`. A 64-bit Raspberry Pi will do.

{{< engines >}}

## 1. Create the bot in Fluxer

Under User Settings → Applications, create an application and copy its bot token. **The account that owns the application is always
bot root**, so use the one you'll run the bot from.

## 2. Make its folder

{{< engine docker >}}
```sh
mkdir barista && cd barista
mkdir -p data config public plugins/local plugins/repos secrets
printf '%s' '<the bot token>' > secrets/bot_token
sudo chown -R 1000:1000 data config public plugins secrets   # the bot runs as user 1000
sudo chmod 700 config secrets
```
{{< /engine >}}

{{< engine podman >}}
```sh
mkdir barista && cd barista
mkdir -p data config public plugins/local plugins/repos secrets
printf '%s' '<the bot token>' > secrets/bot_token
chmod 700 config secrets
```

Do this as your own user, without `sudo`. The files stay yours.
{{< /engine >}}

## 3. Add `compose.yaml`

{{< engine docker >}}
```yaml
services:
  bot:
    image: ghcr.io/bitrot-cafe/barista:latest # better: pin a release
    environment:
      BARISTA_TOKEN_FILE: /run/secrets/bot_token
      # BARISTA_INSTANCE: chat.example.com    # your own instance, if not fluxer.app
      # BARISTA_PREFIX: "?"                   # the default is !
    volumes:
      - ./data:/app/data                      # the database
      - ./config:/app/config                  # plugins' secrets
      - ./public:/app/public                  # the web command list, if you turn it on
      - ./plugins/local:/app/plugins/local    # your own plugins
      - ./plugins/repos:/app/plugins/repos    # plugin repos, which the bot manages
      - ./secrets/bot_token:/run/secrets/bot_token:ro
    restart: unless-stopped
    stop_grace_period: 15s
```
{{< /engine >}}

{{< engine podman >}}
```yaml
services:
  bot:
    userns_mode: keep-id:uid=1000,gid=1000   # the bot's files belong to you
    image: ghcr.io/bitrot-cafe/barista:latest # better: pin a release
    environment:
      BARISTA_TOKEN_FILE: /run/secrets/bot_token
      # BARISTA_INSTANCE: chat.example.com    # your own instance, if not fluxer.app
      # BARISTA_PREFIX: "?"                   # the default is !
    volumes:
      - ./data:/app/data:z                    # the database
      - ./config:/app/config:z                # plugins' secrets
      - ./public:/app/public:z                # the web command list, if you turn it on
      - ./plugins/local:/app/plugins/local:z  # your own plugins
      - ./plugins/repos:/app/plugins/repos:z  # plugin repos, which the bot manages
      - ./secrets/bot_token:/run/secrets/bot_token:ro,z
    restart: unless-stopped
    stop_grace_period: 15s
```

The `:z` lets the bot read the folders on systems with SELinux, such as Fedora. Elsewhere it does nothing.
{{< /engine >}}

`restart: unless-stopped` matters: the bot restarts itself by exiting.

## 4. Start it

{{< engine docker >}}
```sh
docker compose up -d
docker compose logs -f
```
{{< /engine >}}

{{< engine podman >}}
```sh
podman-compose up -d
podman-compose logs -f
```

To start the bot when the machine boots, also run this once:

```sh
systemctl --user enable podman-restart.service
loginctl enable-linger
```
{{< /engine >}}

Look for `Logged in as …`. While the bot isn't in any server, the log also has a link that adds it to one. Open the link and pick a
server.

## 5. Say hello

```text
!ping
!about
!help
```

`ping` is the only plugin that's enabled on a new bot.

## 6. Give it a log channel

Warnings, errors and important changes go to a channel you choose. Use a private one:

```text
!admin config set core log_channel <channel id>
```

## 7. Add a plugin

```text
!root plugins add https://github.com/bitrot-cafe/barista-plugins
!root plugins enable whoami
!whoami
```

`add` downloads the repo and lists its plugins, but enables nothing. `enable` shows what the plugin needs, waits for you to press
✅, and starts it.

## Next

- [Running your bot](operating.md): more admins, more plugins, updates and backups.
- [Security and data](security.md): read this before you add plugins from someone else.
- [Writing plugins](writing-plugins.md): make your own.
