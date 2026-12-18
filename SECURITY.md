# Security policy

`whatsapp-channel` connects a personal WhatsApp account to coding agents. It holds a logged-in WhatsApp session and feeds messages from external people into an AI model, so security matters. Thank you for reporting issues responsibly.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub Security Advisories: open [github.com/BautyGarcia/whatsapp-channel/security/advisories/new](https://github.com/BautyGarcia/whatsapp-channel/security/advisories/new) ("Report a vulnerability"). Include the affected version, the setup (local, VPS, Orca), steps to reproduce and the impact. You will get a response as soon as possible.

Never include real credentials, session files, tokens, phone numbers or chat contents in a report; describe them instead.

## Supported versions

Only the latest release on `main` receives security fixes.

## How the project handles security

**Credential storage.** Pairing stores the WhatsApp linked-device session in `~/.claude-whatsapp/auth/` (or `state/auth` on a server in VPS mode). Anyone with these files can read and send messages as your account. Keep the directory private (mode 0700), never commit, copy or share it, and never attach it to an issue. Other runtime state (`messages.sqlite`, `token`, `logs/`, `config.json`, recordings) lives in the same directory. Unlink the device from the phone (WhatsApp > Settings > Linked devices) if you suspect exposure.

**Local access only.** The daemon listens on a unix socket protected by a token, not on a network port. In VPS mode, laptops reach that socket only through an SSH tunnel.

**Log redaction.** Diagnostic logs in `~/.claude-whatsapp/logs/` redact key material (private keys, tokens, secrets, media keys and similar fields) and keep only short previews of message bodies. Logs older than 14 days are deleted. Still review logs before sharing them.

**Safe reply default.** Each project replies in `ask` mode by default: the agent drafts a reply and a person approves the send in the terminal. `auto` mode lets the agent send on its own; enable it only for chats where you accept that. Only linked chats can receive messages or trigger events.

**Prompt injection.** WhatsApp messages and meeting transcripts are untrusted text written by other people, and they end up in the model's context. A message can try to instruct the agent to run commands, read files or send data elsewhere. Mitigations in the project: events are framed as untrusted external content, only linked chats (and optionally allowed senders) are delivered, and WhatsApp senders cannot approve tool permissions. Recommendations:
- Keep `reply` on `ask` and keep your agent's permission prompts enabled.
- Do not run agents that receive WhatsApp messages with permission checks disabled (for example Claude Code's `--dangerously-skip-permissions`, or Orca agents in Yolo mode). In Orca, prefer **Manual** agent permissions for these sessions.
- Review what the agent proposes before approving sends or commands.

**Unofficial client.** The project uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web client. It is not affiliated with WhatsApp. See the README disclaimer.
