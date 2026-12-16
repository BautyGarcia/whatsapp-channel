# Setup guide for agents (Claude Code)

You are helping a user install **whatsapp-channel**, a Claude Code plugin that pushes messages from their personal WhatsApp into a Claude Code session. Follow these steps in order. Every command is safe to re-run. Speak the user's language. Never send WhatsApp messages yourself, and never print or commit `~/.claude-whatsapp/auth`, `token` or `.whatsapp-links.json`.

Ask the user first: **local mode** (the daemon runs on this computer; simplest) or **VPS mode** (the daemon runs on their own server, so the laptop can sleep or travel without losing messages).

## 1. Check prerequisites

```sh
node -v          # need 22.13 or newer
claude --version # Claude Code with channels (research preview)
git --version
```

- Node too old: install Node 22 LTS or newer (for example with nvm: `nvm install 22 && nvm use 22`).
- Channels need a Claude Code version that supports them and a plan where they are enabled (Pro, Max, Ultra; Team/Enterprise need an admin to enable channels). They do not work with `claude -p`.
- Tell the user the risk once: this is an unofficial WhatsApp client (linked device, like WhatsApp Web). WhatsApp's terms do not allow it and numbers can be limited or banned. Server (datacenter) connections are somewhat riskier.

## 2. Install and build

```sh
git clone https://github.com/BautyGarcia/whatsapp-channel.git   # skip if already cloned
cd whatsapp-channel
npm install            # installs, applies the Baileys patch, builds dist/
npm test               # optional: typecheck + tests
npm link               # optional: makes the whatsapp-channel command available everywhere
```

Without `npm link`, run `node dist/cli.js <command>` or `npx whatsapp-channel <command>` from the repo.

## 3a. Local mode: pair WhatsApp

```sh
whatsapp-channel daemon stop 2>/dev/null || true
whatsapp-channel login
```

The QR appears in the terminal. Ask the user to scan it: phone → WhatsApp → Settings → Linked devices → Link a device. The user must do this; you cannot. Then:

```sh
whatsapp-channel daemon
whatsapp-channel status     # connection: open (connected)
```

## 3b. VPS mode: server, then tunnel

Follow [docs/VPS.md](docs/VPS.md). In short, on the server:

```sh
mkdir -p ~/whatsapp-channel-server && cd ~/whatsapp-channel-server
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cp whatsapp-channel/deploy/docker-compose.yml .
mkdir -p state && sudo chown 1000:1000 state
docker compose build && docker compose up -d
docker compose stop daemon
docker compose run --rm daemon node dist/cli.js login     # user scans the QR
docker compose up -d daemon
echo "$(pwd)/state/daemon.sock"
```

On the laptop (close sessions and run `whatsapp-channel daemon stop` if a local daemon was used before):

```sh
whatsapp-channel remote setup --host <ssh-host> --socket <absolute path>/state/daemon.sock
whatsapp-channel remote status
```

## 4. Link chats in each project folder

The daemon must have seen the chat (a message arrived while it was running, or it is a group the user is in).

```sh
cd ~/clients/client-x
whatsapp-channel link            # interactive menu: the user picks the chat, label, mode and allowed senders
```

If there is no terminal for the menu, ask the user for the chat and run `whatsapp-channel link --chat <jid or phone> --label "<name>"`. Repeat for every project.

## 5. Open Claude Code with the channel

In the project folder, in an interactive terminal:

```sh
whatsapp-channel claude
```

The user confirms the development-channel prompt (and the MCP server the first time). To resume the last conversation: `whatsapp-channel claude --continue`.

## 6. Verify

```sh
whatsapp-channel doctor
whatsapp-channel status          # subscribers should count the open sessions
whatsapp-channel logs --since 30m --level warn
```

Ask the user to have someone send a message in a linked chat. It should appear in the Claude Code session as a channel event.

## 7. Optional: meeting transcripts (macOS, Apple Silicon)

`whatsapp-channel meeting` records a call and transcribes it locally (README "Meeting transcripts"). It needs the Xcode Command Line Tools (`xcode-select --install`), `uv`, and disk space for the model (15 GB for the default Voxtral Small 4-bit, 3.2 GB for `--model mini`). The first run is interactive (device selection), so the user runs it in their own terminal: macOS asks that terminal for Microphone and System Audio Recording permission. Do not run it on the user's behalf without asking.

## If something fails

- `daemon is not accepting clients`: local mode → `whatsapp-channel daemon`; VPS mode → `whatsapp-channel remote status` and check the tunnel log `~/.claude-whatsapp/logs/tunnel.log`.
- No events arrive: `whatsapp-channel logs --since 1h --component daemon` and look for `chat_not_linked`, `sender_not_allowed`, `not_mentioned` or `history_not_pushed`.
- `Bad daemon token` in VPS mode: run `whatsapp-channel remote setup ...` again; it copies the token from the server.
- More: README "Troubleshooting".
