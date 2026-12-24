# whatsapp-channel

[![CI](https://github.com/BautyGarcia/whatsapp-channel/actions/workflows/ci.yml/badge.svg)](https://github.com/BautyGarcia/whatsapp-channel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)
[![M8ven Score](https://m8ven.ai/badge/mcp/bautygarcia-whatsapp-channel-qmu7jx?v=d6a0857101012f4f98352d130ee68c1f)](https://m8ven.ai/mcp/bautygarcia-whatsapp-channel-qmu7jx?s=readme)

Connect **your personal WhatsApp** to the coding agent working in each of your projects. Messages from the chats you link to a project reach that project's agent without polling, and the agent can reply, react, read history and save attachments.

It works with:

- **[Claude Code](https://code.claude.com/docs/en/channels)** in the terminal, as a channel plugin: linked chats arrive in the open session as channel events.
- **[Orca](https://orca.dev) Chat UI**, with **Claude** or **Codex**: a local bridge delivers linked chats (and meeting transcripts) to each project's lead Chat UI session, and a standard tools-only **MCP server** lets the agent reply, react and read history.

It also includes **`whatsapp-channel meeting`**, which records a call on your Mac and transcribes it locally (Voxtral on MLX), and hands the transcript to the project's agent.

It works as a linked device, like WhatsApp Web (through [Baileys](https://github.com/WhiskeySockets/Baileys)), not through the official Business API. It is meant for a small number of your own chats, not as a bot platform.

> **Unofficial client.** This project is not affiliated with, endorsed by, or supported by WhatsApp/Meta, Anthropic or the Orca team. It uses Baileys, an unofficial WhatsApp Web implementation. WhatsApp's Terms of Service do not allow unofficial clients, and your number can be limited or banned, especially with automation or bulk sending. Use it with your own number and a few chats, at your own risk.

> **Let an agent set it up:** open Claude Code in the cloned repo and say *"set up whatsapp-channel for me"*, or run `/whatsapp-channel:setup` once the plugin is loaded. The agent follows [AGENTS.md](AGENTS.md).

## Quickstart

```sh
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cd whatsapp-channel
npm install          # installs, applies the Baileys patch, builds dist/
npm link             # optional, puts the whatsapp-channel command on your PATH

whatsapp-channel login            # scan the QR: WhatsApp > Settings > Linked devices > Link a device

cd ~/clients/client-x
whatsapp-channel link             # pick the chats for this project
whatsapp-channel claude           # Claude Code with the WhatsApp channel
```

Using Orca instead of the Claude Code terminal? Do the same until `link`, then follow [Orca Chat UI](#orca-chat-ui-claude--codex) or **[docs/ORCA.md](docs/ORCA.md)**.

Check with `whatsapp-channel doctor` and `whatsapp-channel status`. Resume the last Claude Code conversation with `whatsapp-channel claude --continue`.

If you cannot scan a QR: `whatsapp-channel login --pairing <phone with country code>`, then enter the code on the phone.

## Modes at a glance

| Mode | What it does | Where |
| --- | --- | --- |
| **Claude Code channel** | `whatsapp-channel claude` starts Claude Code with the plugin's MCP server, which pushes linked chats into the session as channel events. | [Quick start: local mode](#quick-start-local-mode) |
| **Orca Chat UI + standard MCP** | `whatsapp-channel orca bridge` (a background LaunchAgent on macOS) sends linked chats and `meetings/` transcripts to the project's lead Chat UI session with `orca agent send`. `whatsapp-channel mcp` is a tools-only MCP server for Claude and Codex in Orca (or any MCP client). | [docs/ORCA.md](docs/ORCA.md) |
| **VPS over SSH tunnel** | The daemon runs on your own server, so messages keep arriving while your laptop sleeps. The laptop reaches it through an SSH unix-socket tunnel. Works with both Claude Code and Orca. | [docs/VPS.md](docs/VPS.md) |
| **Meeting transcription** | `whatsapp-channel meeting` records your microphone and the other side of a call, transcribes locally in Spanish, and writes `meetings/` in the project for the agent. | [Meeting transcripts](#meeting-transcripts-macos) |

## How it works

In Claude Code channel mode:

1. A background **daemon** holds the WhatsApp connection (a linked device) and stores messages of linked chats in SQLite. It runs either on your computer (local mode) or on your own server (VPS mode).
2. Each project folder has a `.whatsapp-links.json` listing its chats. When a message arrives in a linked chat, the daemon saves it as *pending* for that project.
3. Each Claude Code session started with `whatsapp-channel claude` runs this plugin's **MCP server**. It connects to the daemon over a unix socket (through an SSH tunnel in VPS mode), says which project it is, and receives that project's messages.
4. The MCP server turns each message into a **channel event**: the new message, who sent it, the chat's reply mode and policy, and the recent conversation. Claude Code adds it to the conversation.
5. To answer, Claude calls the `reply` tool. The daemon sends the message through WhatsApp. A pending message is only cleared after the session confirms it delivered the event, so nothing is lost while a session is closed or disconnected, and sessions reconnect on their own.

In Orca mode, the same daemon feeds the Orca bridge instead, which injects each message into the linked Chat UI session; the agent answers with the tools of the standard MCP server. See [docs/ORCA.md](docs/ORCA.md).

## Requirements

| | Needed for | Notes |
| --- | --- | --- |
| Node.js **22.13 or newer** | Everything | Uses `node:sqlite`. Node prints an experimental warning for SQLite; it is harmless. |
| macOS or Linux | Everything | Windows is not supported (unix sockets, launchd/systemd). |
| A phone with WhatsApp | Pairing | Scan the QR once. |
| Claude Code with channels support (research preview) | Claude Code channel mode | Signed in with a plan where channels are available. Use an interactive session; channels are ignored with `claude -p`. |
| Orca with Chat UI | Orca mode | Claude or Codex sessions. The background bridge LaunchAgent (`orca install`) is macOS-only; elsewhere run `orca bridge` in the foreground. |
| A Linux server with Docker or Node 22.13+, and SSH key access | VPS mode | See [docs/VPS.md](docs/VPS.md). |
| **macOS on Apple Silicon**, Xcode Command Line Tools, `uv` | `meeting` only | Recording uses Core Audio process taps (macOS 14.4+). Transcription runs on MLX. |

## Quick start: local mode

```sh
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cd whatsapp-channel
npm install          # builds dist/
npm link             # optional, puts the whatsapp-channel command on your PATH

whatsapp-channel login            # scan the QR: WhatsApp > Settings > Linked devices > Link a device
whatsapp-channel daemon           # starts in the background (sessions also start it when needed)

cd ~/clients/client-x
whatsapp-channel link             # pick the chats for this project
whatsapp-channel claude           # Claude Code with the WhatsApp channel
```

## Quick start: VPS mode (daemon on your server)

The daemon runs on a server that is always on; your laptop only runs Claude Code and connects through an SSH tunnel. Use it if your laptop sleeps or travels. Step by step (Docker or systemd, pairing, tunnel, moving an existing setup, updates): **[docs/VPS.md](docs/VPS.md)**.

```sh
# server
mkdir -p ~/whatsapp-channel-server && cd ~/whatsapp-channel-server
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cp whatsapp-channel/deploy/docker-compose.yml . && mkdir -p state && sudo chown 1000:1000 state
docker compose build && docker compose up -d
docker compose stop daemon && docker compose run --rm daemon node dist/cli.js login   # scan the QR
docker compose up -d daemon && echo "$(pwd)/state/daemon.sock"

# laptop
whatsapp-channel remote setup --host <ssh-host> --socket <absolute path>/state/daemon.sock
```

## Linking chats and reply policies

`.whatsapp-links.json` in the project folder (see `examples/whatsapp-links.json`):

```json
{
  "links": [
    { "chat": "5491112345678@s.whatsapp.net", "label": "Client X", "mode": "all", "allow": ["5491112345678"] },
    { "chat": "120363000000000000@g.us", "label": "Client X group", "mode": "mentions", "allow": ["5491112345678"], "reply": "auto", "policy": "Answer questions about the project; never share prices." }
  ],
  "reply": "ask",
  "sendDelayMs": { "min": 600, "max": 1800 }
}
```

| Field | Meaning |
| --- | --- |
| `chat` | Chat JID: `...@s.whatsapp.net` (direct) or `...@g.us` (group). A phone number also works. |
| `label` | Name shown to Claude. |
| `mode` | `all`, or `mentions` (groups: only messages that mention you). |
| `allow` | Senders allowed to trigger events. Empty = everyone in that chat. Fill it for groups. |
| `reply` / `links[].reply` | `ask` (default): Claude proposes the reply and you approve the send in the terminal. `auto`: Claude may send when appropriate; Claude Code permissions still apply. |
| `links[].policy` | Your instructions for that chat: how, when and why to write there. |
| `sendDelayMs` | Random pause before sending, with a typing indicator. |

Change reply modes and policies with `whatsapp-channel reply`, remove a link with `whatsapp-channel unlink <jid>`. Links are re-read on every event, so edits apply without restarting.

## Tools the agent gets

| Tool | What it does |
| --- | --- |
| `reply` | Send a message to a linked chat (optional `quote_id`). |
| `react` | React with an emoji (empty clears). |
| `fetch_messages` | Read history of a linked chat. |
| `list_linked_chats` | Links, reply modes and policies of this project. |
| `download_attachment` | Save media and return a local path (copied from the server in VPS mode). |

## Commands

| Command | |
| --- | --- |
| `whatsapp-channel login [--pairing <phone>]` | Pair with a QR or code. Stop the daemon first. |
| `whatsapp-channel daemon [--foreground] [--mock]` / `daemon stop` | Start / stop the local daemon. |
| `whatsapp-channel claude [claude args...]` | Start Claude Code with the channel. |
| `whatsapp-channel link` / `unlink <jid>` | Link / unlink a chat in the current folder. |
| `whatsapp-channel reply [...]` | Reply mode and policy per project or chat. |
| `whatsapp-channel status` | Connection, subscribers, pending counts, this project's links. |
| `whatsapp-channel doctor` | Check Node, Claude Code, mode, socket, tunnel, daemon, links. |
| `whatsapp-channel logs [options]` | Diagnostic logs (`logs --help`). |
| `whatsapp-channel flush [--hours 12]` | Re-queue recent stored messages of linked chats. |
| `whatsapp-channel remote setup --host <ssh-host> --socket <server daemon.sock>` | VPS mode: configure and start the tunnel. |
| `whatsapp-channel remote status` / `sync` / `uninstall` | Tunnel status / resend project links / back to local mode. |
| `whatsapp-channel meeting [--title X] [--setup] [--model mini]` | Record a call on this Mac and transcribe it locally into `./meetings/` (see below). |
| `whatsapp-channel meeting process <audio-dir>` / `meeting devices` | Transcribe a recording again / list audio inputs and apps. |
| `whatsapp-channel mcp [--project <dir>] [--channel]` | Run the stdio MCP server (tools-only by default for Orca/Codex/Claude Chat UI). |
| `whatsapp-channel orca sessions \| link \| unlink \| status \| bridge \| install` | Bridge WhatsApp messages and meetings into Orca Chat UI sessions ([docs/ORCA.md](docs/ORCA.md)). |
| `whatsapp-channel demo` | In-memory round trip, no WhatsApp account. |
| `whatsapp-channel plugin-path` | Path for `claude --plugin-dir`. |

## Orca Chat UI (Claude & Codex)

If you use [Orca](https://orca.dev) to run Claude Code and Codex in Chat UI and manage them from your phone, you can bridge WhatsApp messages and `meetings/` transcripts directly into each project's lead Chat UI session without keeping terminal tabs open:

```sh
whatsapp-channel orca sessions
whatsapp-channel orca link orca_session_id:<id>
whatsapp-channel orca install
```

Register `whatsapp-channel mcp` once in Orca's **Settings → MCP servers** so both Claude and Codex can read history and send replies. Full setup and orchestration guide: [docs/ORCA.md](docs/ORCA.md).

## Meeting transcripts (macOS)

`whatsapp-channel meeting` records a call on your Mac (Meet, a WhatsApp call, Zoom...), transcribes it locally in Spanish, and hands it to the Claude session of the project you run it in.

```sh
cd ~/projects/my-client
whatsapp-channel meeting --title "kickoff"   # first run asks which mic and which "other side" to use
# ...talk... press Enter (or Ctrl+C) to stop
```

- **Two tracks.** Your microphone, and the other side: all Mac audio or a single app (a Core Audio process tap, macOS 14.4+), or any input device such as BlackHole. Change them with `--setup`; they are saved in the `meeting` section of `~/.claude-whatsapp/config.json`, together with `labels` (default `Vos` / `Cliente`) and `model`.
- **Transcription.** Silero VAD finds who speaks when (the timestamps come from it, not from the model), each speech segment is transcribed with [Voxtral](https://mistral.ai/news/voxtral) on MLX, the speaker bleed into the mic is removed, and both tracks are interleaved as `[mm:ss] Vos: ...` / `[mm:ss] Cliente: ...`, marking crosstalk with `(superpuesto)`. It runs after you stop; slow is fine.
- **Models and memory.** Default: Voxtral Small 24B in 4 bits ([weights](https://huggingface.co/MarkusKaemmerer/Voxtral-Small-24B-2507-4bit-dense-encoder)): a 15 GB download and about 15 to 19 GB of memory while it runs, so a 32 GB Mac stays usable. `--model mini` uses Voxtral Mini 3B in 4 bits (3.2 GB download, about 6 GB of memory, faster, slightly less accurate). Needs Apple Silicon. The first run creates a Python environment with `uv` in `~/.claude-whatsapp/meeting-venv` and downloads the model with a progress bar. The Swift recorder is compiled on first use (needs the Xcode Command Line Tools: `xcode-select --install`).
- **Output.** `meetings/YYYY-MM-DD-HHMM[-title].md` (header and dialogue) and a `.json` with the raw segments in the project; the audio stays in `~/.claude-whatsapp/meetings/<id>/`. In a git repo, `meetings/` is added to `.git/info/exclude`. If transcription fails, the audio is kept: retry with `whatsapp-channel meeting process <audio-dir>`.
- **Claude.** The channel MCP watches `meetings/` and sends one event per new transcript (`kind=meeting`), also for transcripts written while no session was open. Following the `meeting-notes` skill, Claude writes `<name>.corrected.md` (fixes from project context, each change marked, nothing invented) and `<name>.summary.md` (summary, decisions, to-dos with owners, open questions, what the client asked for), and leaves the original untouched.
- **Permissions.** macOS asks your terminal app (Terminal, iTerm, Warp...) for **Microphone** and **System Audio Recording**. If you denied them: System Settings > Privacy & Security > Microphone, and > Screen & System Audio Recording > "System Audio Recording Only", enable the terminal, then quit and reopen it. A track that stays digitally silent triggers a warning while recording.
- **Tips.** Use headphones: without them your mic also records the other person from the speakers (the bleed is filtered, but headphones are cleaner). **Tell the other person you are recording**; in many places it is required.

## Configuration reference

State lives in `~/.claude-whatsapp/` (`auth/`, `messages.sqlite`, `daemon.sock`, `token`, `logs/`, `config.json`).

| Setting | Meaning |
| --- | --- |
| `WHATSAPP_CHANNEL_HOME` | State directory (default `~/.claude-whatsapp`). On a server, the mounted `/data`. |
| `WHATSAPP_CHANNEL_SOCKET` | Use the daemon at this socket and never start a local one (VPS mode without `config.json`). |
| `~/.claude-whatsapp/config.json` | `{"mode":"remote","socket":"~/.claude-whatsapp/remote.sock","host":"<ssh-host>","remoteSocket":"<server path>"}`, written by `remote setup`. `"mode":"local"` returns to local mode. |
| `WHATSAPP_CHANNEL_DEBUG` | Log level: unset/`1`/`debug` = everything (default), `info`, `0` = warnings and errors. |
| `WHATSAPP_CHANNEL_OFFLINE_PUSH_HOURS` | Incoming messages that WhatsApp queued while the daemon was offline are pushed as events if they are newer than this many hours (default 12; `0` disables). |
| `WHATSAPP_CHANNEL_TRANSPORT=mock` | Run without WhatsApp (testing). |
| `WHATSAPP_CHANNEL_LOG_LEVEL` | Baileys log level (default `silent`). |

## Logs

Structured JSON lines in `~/.claude-whatsapp/logs/`: `daemon-*.jsonl` (connection, every message and routing decision, pending/push/ack, subscribers, sleep detection), `mcp-<project>-*.jsonl` (each session: pushes, notifications, acks, tool calls), plus hook and CLI logs. Message bodies are limited to a short preview and key material is redacted. Files older than 14 days are deleted.

```sh
whatsapp-channel logs --follow
whatsapp-channel logs --since 3h --level warn
whatsapp-channel logs --grep <message id>
```

In VPS mode, `logs` merges the server daemon's lines (fetched through the tunnel) with the local session logs.

## Troubleshooting

- **Messages arrive but no event fires after sleep.** When the computer sleeps, WhatsApp queues messages and delivers them as history on reconnect. Recent incoming ones are pushed anyway (see `WHATSAPP_CHANNEL_OFFLINE_PUSH_HOURS`); older ones are stored only. `whatsapp-channel flush` re-queues them. VPS mode avoids the problem.
- **A session stopped receiving events.** Sessions reconnect on their own with backoff and then receive everything pending. If it persists, check `whatsapp-channel status` (subscribers) and `logs`, or restart the session with `whatsapp-channel claude --continue`.
- **`Delivered late` in an event.** The message waited while the session was disconnected; the event shows its original time.
- **Voice messages.** WhatsApp sends no transcript and Claude cannot listen to audio. The event says so; `download_attachment` only saves the file.
- **`Closing session` / libsignal output.** Harmless session rotation printed by the WhatsApp encryption library.
- **The channel does not register.** Channels are ignored in `claude -p`. If the MCP protocol negotiation fails, start with `MCP_PROTOCOL_NEGOTIATION=legacy`. On Team/Enterprise plans an admin must enable channels.
- **Logged out (401).** Pair again with `whatsapp-channel login`.
- **VPS mode: `remote daemon unreachable`.** `whatsapp-channel remote status`, then check `~/.claude-whatsapp/logs/tunnel.log` and that `ssh <host>` works without a password.

## Security and risks

- **Unofficial client.** WhatsApp's terms do not allow unofficial clients. Numbers can be limited or banned, especially with automation or bulk sending. Connections from servers (datacenter IPs) are somewhat riskier. Use your own number and a few chats. Not affiliated with WhatsApp or Anthropic.
- **Prompt injection.** WhatsApp messages are untrusted text in the model's context. Only linked chats are delivered or can be replied to; events are labeled as untrusted; permission relay is not implemented, so a WhatsApp sender cannot approve commands. Keep `ask` mode and Claude Code's permission prompts on, and do not run with `--dangerously-skip-permissions` unless you accept that risk.
- **Credentials.** `~/.claude-whatsapp/auth/` (or the server's `state/auth`) is a logged-in WhatsApp session: keep it private (mode 0700), never commit or share it. The daemon listens only on a unix socket protected by a token; VPS mode reaches it only through SSH.
- Two daemons must never run with the same credentials. In VPS mode the laptop refuses to start a local daemon.

## Development

```sh
npm install
npm test        # typecheck + unit tests (Baileys mocked)
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT, © 2026 Bautista García. See [LICENSE](LICENSE).

## Español

Conecta tu WhatsApp personal con el agente que trabaja en cada proyecto: **Claude Code** en la terminal (como plugin de canales) u **Orca** en Chat UI, con **Claude o Codex**. Los chats vinculados a un proyecto llegan solos, y el agente puede responder, reaccionar y leer el historial.

- **Modo local:** `npm install`, `whatsapp-channel login` (escaneá el QR), `whatsapp-channel link` en la carpeta del proyecto y `whatsapp-channel claude`.
- **Orca:** registrá `whatsapp-channel mcp` en los servidores MCP de Orca, vinculá el proyecto a su Chat UI con `whatsapp-channel orca link orca_session_id:<id>` y dejá el puente corriendo con `whatsapp-channel orca install`. Ver [docs/ORCA.md](docs/ORCA.md).
- **Modo VPS:** el daemon corre en tu servidor con Docker y tu compu se conecta por un túnel SSH, así puede dormir sin perder mensajes. Ver [docs/VPS.md](docs/VPS.md).
- **Que lo instale un agente:** pedile a Claude Code "configurame whatsapp-channel" y sigue [AGENTS.md](AGENTS.md).
- **Reuniones:** `whatsapp-channel meeting` graba una llamada en la Mac (tu micrófono y el audio del otro lado), la transcribe localmente en español con Voxtral y se la pasa a la sesión del proyecto, que arma una versión corregida y un resumen. Usá auriculares y avisale a la otra persona que estás grabando.
- **Riesgo:** no es la API oficial; WhatsApp puede limitar o bloquear el número. Los mensajes de clientes son contenido no confiable: dejá el modo `ask` y aprobá cada envío.

## Documentation

- [docs/ORCA.md](docs/ORCA.md): Orca Chat UI integration (Claude & Codex)
- [docs/VPS.md](docs/VPS.md): daemon on your own server
- [AGENTS.md](AGENTS.md): setup guide for agents
- [SECURITY.md](SECURITY.md): security policy and safe-use notes
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and pull requests
- [CHANGELOG.md](CHANGELOG.md)
