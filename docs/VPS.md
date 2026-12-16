# Run the daemon on your own server (VPS mode)

In local mode the daemon runs on the same computer as Claude Code. When that computer sleeps, the daemon stops receiving, and WhatsApp delivers the queued messages later. In **VPS mode** the daemon runs on a server that stays on 24/7. Your laptop only runs the Claude Code sessions and reaches the daemon through an SSH tunnel. Messages that arrive while the laptop sleeps wait on the server and are delivered when a session reconnects.

Nothing is exposed to the internet: the daemon only listens on a unix socket, and the laptop reaches it over SSH with your key. The server needs outbound internet access to WhatsApp.

Tested layout: any Linux server with Docker (or Node 22.13+ for the systemd variant). Dokploy, Coolify and similar panels are optional; see the notes at the end.

## 1. Server: start the daemon with Docker

On the server:

```sh
mkdir -p ~/whatsapp-channel-server && cd ~/whatsapp-channel-server
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cp whatsapp-channel/deploy/docker-compose.yml .
mkdir -p state && sudo chown 1000:1000 state   # the container runs as uid 1000
docker compose build
docker compose up -d
docker compose logs -f daemon                  # Ctrl-C to stop following
```

The compose file mounts `./state` at `/data`. That folder holds the WhatsApp credentials (`auth/`), the message database, the socket `daemon.sock`, the daemon `token` and the logs. Keep it private and back it up like a password.

Without Docker (systemd): install Node 22.13 or newer, create a user `whatsapp`, put the repo in `/opt/whatsapp-channel/app`, run `npm ci && npm run build`, create `/opt/whatsapp-channel/state` owned by that user, then install `deploy/whatsapp-channel.service` as described in the file.

## 2. Server: pair WhatsApp (QR)

Stop the daemon first, because the login needs the WhatsApp connection to itself:

```sh
docker compose stop daemon
docker compose run --rm daemon node dist/cli.js login
```

Scan the QR with the phone: WhatsApp → Settings → Linked devices → Link a device. If you cannot scan, use `login --pairing <phone with country code>` and type the code on the phone. Then:

```sh
docker compose up -d daemon
docker compose exec daemon node dist/cli.js status    # connection: open (connected)
```

With systemd: `sudo -u whatsapp WHATSAPP_CHANNEL_HOME=/opt/whatsapp-channel/state node /opt/whatsapp-channel/app/dist/cli.js login` while the service is stopped.

Find the absolute socket path, you need it on the laptop:

```sh
echo "$(pwd)/state/daemon.sock"
```

## 3. Laptop: connect through the tunnel

Requirements: `ssh <host>` must work without a password prompt (key-based login; an alias in `~/.ssh/config` is fine). Install this repo on the laptop too (`npm install`), because the plugin and the CLI run there.

```sh
cd whatsapp-channel
whatsapp-channel remote setup --host <ssh-host> --socket /home/<user>/whatsapp-channel-server/state/daemon.sock
```

`remote setup`:

- writes `~/.claude-whatsapp/config.json` with `"mode": "remote"`;
- installs a tunnel keeper: a launchd LaunchAgent on macOS (`~/Library/LaunchAgents/com.whatsapp-channel.tunnel.plist`) or a systemd user unit on Linux (`~/.config/systemd/user/whatsapp-channel-tunnel.service`). It runs `ssh -N -L ~/.claude-whatsapp/remote.sock:<server socket> <host>` and restarts it when it drops (sleep, network change, server reboot);
- copies the daemon `token` from the server over ssh (skip with `--no-token`);
- refuses to run while a local daemon is running, so two daemons never share the same WhatsApp credentials.

Check:

```sh
whatsapp-channel remote status
whatsapp-channel status
whatsapp-channel doctor
```

`status` should show `mode: remote`, `local daemon: not running` and `connection: open (connected)`.

## 4. Laptop: link chats and open sessions

Same as local mode, from each project folder:

```sh
cd ~/clients/client-x
whatsapp-channel link
whatsapp-channel claude
```

Each request from the laptop carries that project's `.whatsapp-links.json`, so the server knows which chats belong to which project. After changing links while no session is open, run `whatsapp-channel remote sync`.

## Moving an existing local setup to a server

1. Close every Claude Code session that uses the channel.
2. On the laptop: `whatsapp-channel daemon stop`. Keep a backup: `cp -a ~/.claude-whatsapp ~/.claude-whatsapp.backup`.
3. Copy the state to the server: `auth/`, `messages.sqlite` (plus `-wal`/`-shm` if present), `token` and `projects.json` into the server's `state/`, owned by uid 1000 (Docker) or the service user.
4. Start the server daemon and check `connection: open`.
5. Run `remote setup` on the laptop, then move the laptop's `auth/` credentials out of the way (keep the backup) so nothing on the laptop can start a second daemon with them.
6. Reopen the sessions with `whatsapp-channel claude --continue`.

Never run the laptop daemon and the server daemon with the same credentials at the same time.

## Update, rollback, uninstall

**Update the server:** `git -C whatsapp-channel pull && docker compose build && docker compose up -d`. The state folder is kept.

**Update the laptop:** `git pull && npm install`, then restart the Claude Code sessions (`/exit`, then `whatsapp-channel claude --continue`).

**Back to local mode:** close the sessions, stop the server daemon (`docker compose stop daemon`), copy the server's `state/auth`, `messages.sqlite*` and `token` back to `~/.claude-whatsapp/`, run `whatsapp-channel remote uninstall`, and reopen the sessions.

**Uninstall the server:** `docker compose down` and delete the server folder (this deletes the WhatsApp credentials there).

## Panels (optional)

If you use Dokploy, Coolify or another Docker panel, create a Compose service from `deploy/docker-compose.yml` and use a bind mount for `./state` so the socket is a real file on the host that SSH can forward. Do not add domains or ports.
