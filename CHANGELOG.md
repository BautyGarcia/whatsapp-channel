# Changelog

## 0.4.0 - 2026-12-16

- `whatsapp-channel meeting`: records a call on a Mac (your microphone and the other side through a Core Audio process tap or an input device such as BlackHole) and transcribes it locally in Spanish with Voxtral on MLX (Small 24B in 4 bits by default, `--model mini` for the 3B). Timestamps come from Silero VAD and the speaker bleed into the mic is removed. The transcript goes to `<project>/meetings/` and the project's Claude session is told about it (an event with `kind=meeting`), which then writes a corrected copy and a summary following the new `meeting-notes` skill. The daemon is not involved.
- `meeting process <audio-dir>` transcribes an existing recording again; `meeting devices` lists inputs and apps.
- `remote setup` keeps the rest of `config.json` (such as the `meeting` section).

## 0.3.0 - 2026-12-16

- Sessions reconnect to the daemon on their own (backoff with jitter, heartbeat) and receive everything that stayed pending. Messages that waited more than a minute are marked "Delivered late" with their original time.
- VPS mode: the daemon can run on a server and laptops reach it through an SSH unix-socket tunnel kept alive by launchd (macOS) or a systemd user unit (Linux). New commands: `remote setup|status|sync|uninstall`. In remote mode nothing starts a local daemon.
- The server daemon routes with copies of each project's `.whatsapp-links.json` sent by the clients. `download_attachment` copies media from the server to the laptop. `logs` merges server daemon logs.
- Docker image, docker-compose file and systemd unit for servers (`deploy/`), plus [docs/VPS.md](docs/VPS.md).
- `whatsapp-channel doctor`, agent setup guide ([AGENTS.md](AGENTS.md)) and a `setup` skill.
- Structured diagnostic logging and the `logs` command.
- Incoming messages that WhatsApp queued while the daemon was offline are pushed as events when recent.
- Audio messages tell Claude that there is no transcript.

## 0.1.0 - 2026-12-03

- First public release: daemon with Baileys, per-project links, Claude Code channel events, reply/react/fetch tools, chat selector, Baileys QR pairing patch.
