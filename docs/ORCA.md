# Orca Chat UI integration (Claude & Codex)

`whatsapp-channel` can bridge incoming WhatsApp messages and `whatsapp-channel meeting` transcripts directly into **Orca Chat UI** sessions ([orca.dev](https://orca.dev)), so you can use **Claude Code** or **Codex** in Chat UI, orchestrate worker agents across git worktrees, and monitor/approve everything from Orca's mobile app — without keeping raw terminal tabs open.

Works with both **local mode** and **VPS mode** (it connects to the same `~/.claude-whatsapp/daemon.sock` or remote SSH tunnel; no VPS changes needed).

## Architecture

1. **MCP server (`whatsapp-channel mcp`)** — standard tools-only MCP server registered once in Orca (**Settings → MCP servers**). Both Claude and Codex Chat UI sessions get `reply`, `react`, `fetch_messages`, `list_linked_chats`, and `download_attachment` scoped to the project folder. In tools-only mode it does **not** subscribe to inbound daemon pushes or emit `notifications/claude/channel`, so it never competes with the bridge or breaks non-channel MCP clients like Codex.
2. **Local Orca bridge (`whatsapp-channel orca bridge`)** — subscribes to your WhatsApp daemon for every project listed in `~/.claude-whatsapp/orca.json`, watches each project's `meetings/` folder for new transcripts, and injects messages into the project's lead Chat UI session via `orca agent send`.
   - Reconnects automatically with backoff if the daemon socket or SSH tunnel drops or your Mac wakes from sleep.
   - Retries `orca agent send` with backoff if Orca is temporarily closed or busy.
   - Persists delivered message IDs in `~/.claude-whatsapp/orca-delivered.json` so restarts never double-deliver.
   - Hot-reloads `~/.claude-whatsapp/orca.json` when you link or unlink projects.

## Step 1: Register the MCP server in Orca

In Orca, open **Settings → MCP servers** and add a stdio MCP server:

- **Name:** `whatsapp-channel`
- **Command:** `whatsapp-channel`
- **Args:** `mcp`

> If Orca cannot find `whatsapp-channel` on its default `PATH`, pass the full path to `node` as the command and `["/path/to/whatsapp-channel/dist/cli.js", "mcp"]` as args. You can also pass `--project /path/to/repo` if you want a server pinned to a single directory; otherwise it uses the workspace's working directory.

Once added, both **Claude** and **Codex** Chat UI sessions in Orca can call `list_linked_chats`, `fetch_messages`, `reply`, `react`, and `download_attachment`.

## Step 2: Link a project's lead Chat UI session

1. Open your project's main folder in Orca and start a **Chat UI** session (Claude or Codex) to act as the project's lead/coordinator agent.
2. Copy its session ID in Orca (**Copy Orca Session ID**), or list active sessions from your terminal:

   ```sh
   whatsapp-channel orca sessions
   ```

3. Inside the project directory (which already has `.whatsapp-links.json` from `whatsapp-channel link`), bind it to that Orca session:

   ```sh
   whatsapp-channel orca link orca_session_id:<id>
   ```

   Bindings are stored in `~/.claude-whatsapp/orca.json` so your git repos stay clean.

## Step 3: Start the background bridge

Install and start the macOS LaunchAgent so the bridge runs automatically in the background and survives reboots and sleep:

```sh
whatsapp-channel orca install
```

On macOS, Orca bundles its CLI inside `/Applications/Orca.app/Contents/Resources/bin/orca` (often not on `PATH`). `whatsapp-channel orca install` automatically resolves and embeds the absolute paths to `node`, `cli.js`, and `orca` in the LaunchAgent plist.

Check everything at any time:

```sh
whatsapp-channel orca status
```

To run in the foreground instead (or on Linux):

```sh
whatsapp-channel orca bridge
```

To stop and remove the LaunchAgent:

```sh
whatsapp-channel orca uninstall
```

## Step 4: Optional — let the lead agent delegate to Codex/Claude workers

To let your project's lead Chat UI agent spawn worker agents (e.g. Codex in a new git worktree) for larger features while keeping WhatsApp replies in the lead session:

1. Nothing to enable: in current Orca (v1.4.314 and newer) orchestration is built into the Orca runtime and CLI, and there is no toggle under **Settings → Experimental**.
2. Install Orca's official CLI skill so agents know how to spawn and message workers:

   ```sh
   /Applications/Orca.app/Contents/Resources/bin/orca skills install --skill orca-cli
   ```

   (If `orca` is on your `PATH`, `orca skills install --skill orca-cli` works directly.)

## Security & permissions

- **Untrusted framing:** Every WhatsApp message and meeting transcript injected via `orca agent send` carries the same `UNTRUSTED EXTERNAL WHATSAPP MESSAGE` framing, chat policy, and reply-mode instructions as Claude Code terminal mode.
- **Avoid auto-approving destructive tools on WhatsApp-connected sessions:** Orca may enable `--dangerously-skip-permissions` by default for new agents. For sessions that receive external client messages, set **Settings → Agents → Agent Permissions** to **Manual** (or keep `reply` mode on `ask`) so the agent drafts replies and waits for your explicit approval before sending.
- **Keep WhatsApp bound to the main worktree:** `.whatsapp-links.json` and `meetings/` are gitignored local files. Bind your lead session in the project's main folder and let workers use temporary feature worktrees.

## Commands reference

| Command | What it does |
| --- | --- |
| `whatsapp-channel mcp [--project <dir>] [--channel]` | Run the stdio MCP server (tools-only by default for Orca/Codex/Claude Chat UI). |
| `whatsapp-channel orca sessions [--json]` | List active Orca agent sessions and their `orca_session_id`. |
| `whatsapp-channel orca link <orca_session_id> [--project <dir>]` | Bind a project directory to an Orca Chat UI session. |
| `whatsapp-channel orca unlink [--project <dir>]` | Remove a project's Orca session binding. |
| `whatsapp-channel orca status` | Check `orca` CLI, Orca runtime, `daemon.sock`, LaunchAgent, and linked projects. |
| `whatsapp-channel orca bridge` | Run the WhatsApp → Orca bridge in the foreground. |
| `whatsapp-channel orca install` / `uninstall` | Install / remove the macOS LaunchAgent (`com.whatsapp-channel.orca-bridge`). |
