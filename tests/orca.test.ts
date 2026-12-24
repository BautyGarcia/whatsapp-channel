import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DaemonClient } from '../src/client.ts'
import { saveConfig } from '../src/config.ts'
import { Daemon } from '../src/daemon.ts'
import { createChannelServer, TOOLS_CAPABILITIES, toolsInstructions } from '../src/mcp.ts'
import { MockTransport } from '../src/mock-transport.ts'
import { OrcaBridge } from '../src/orca-bridge.ts'
import {
  createOrcaCli,
  DeliveredStore,
  linkOrcaProject,
  normalizeOrcaSessionId,
  orcaLaunchAgentPlist,
  readOrcaConfig,
  unlinkOrcaProject,
} from '../src/orca.ts'

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/**
 * Create a tiny executable Node script that mimics the `orca` CLI JSON protocol,
 * logging every `agent send` call to a JSONL file and supporting configurable transient failures.
 */
function createMockOrcaBin(dir: string, options: { failSendCount?: number } = {}): {
  bin: string
  logFile: string
  readCalls: () => Array<{ id: string; text: string }>
} {
  const bin = path.join(dir, 'mock-orca')
  const logFile = path.join(dir, 'orca-calls.jsonl')
  const failCounterFile = path.join(dir, 'fail-count.txt')
  fs.writeFileSync(failCounterFile, String(options.failSendCount ?? 0))

  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.4.314-mock');
  process.exit(0);
}
if (args[0] === 'status') {
  console.log(JSON.stringify({
    id: 'local-status',
    ok: true,
    result: {
      app: { running: true, pid: process.pid },
      runtime: { state: 'ready', reachable: true, appVersion: '1.4.314-mock' },
    },
  }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({
    id: 'list-1',
    ok: true,
    result: {
      agents: [
        {
          orcaSessionId: 'orca_session_id:11111111-1111-4111-8111-111111111111',
          agent: 'claude',
          kind: 'chat',
          state: 'waiting',
          cwd: '/tmp/example-project',
        },
      ],
    },
  }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'send') {
  const idIdx = args.indexOf('--id');
  const textIdx = args.indexOf('--text');
  const id = idIdx >= 0 ? args[idIdx + 1] : args[2];
  const text = textIdx >= 0 ? args[textIdx + 1] : args[3];
  const remaining = Number(fs.readFileSync(${JSON.stringify(failCounterFile)}, 'utf8').trim() || '0');
  if (remaining > 0) {
    fs.writeFileSync(${JSON.stringify(failCounterFile)}, String(remaining - 1));
    console.log(JSON.stringify({ id: 'err-1', ok: false, error: 'Orca runtime temporarily unavailable' }));
    process.exit(1);
  }
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ id, text }) + '\\n');
  console.log(JSON.stringify({ id: 'send-ok', ok: true, result: { accepted: true, requestId: 'req-123' } }));
  process.exit(0);
}
console.error('Unknown mock-orca args:', args);
process.exit(2);
`
  fs.writeFileSync(bin, script, { mode: 0o755 })
  return {
    bin,
    logFile,
    readCalls: () => {
      if (!fs.existsSync(logFile)) return []
      return fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as { id: string; text: string })
    },
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function deliveredHas(home: string, messageId: string): boolean {
  const file = path.join(home, 'orca-delivered.json')
  if (!fs.existsSync(file)) return false
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { delivered?: Record<string, unknown> }
    return Object.keys(parsed.delivered ?? {}).some((key) => key.endsWith(`/${messageId}`))
  } catch {
    return false
  }
}

test('normalizeOrcaSessionId, link/unlink config, and LaunchAgent plist', () => {
  assert.equal(
    normalizeOrcaSessionId('3540ecf3-47c3-4876-b825-81bf5d6b3595'),
    'orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595',
  )
  assert.equal(
    normalizeOrcaSessionId('  orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595  '),
    'orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595',
  )
  assert.throws(() => normalizeOrcaSessionId(''), /cannot be empty/i)
  assert.throws(() => normalizeOrcaSessionId('has spaces'), /Invalid Orca session ID/i)

  const home = mkTmp('wa-orca-cfg-')
  const project = path.join(home, 'client-repo')
  fs.mkdirSync(project)
  const b1 = linkOrcaProject(home, project, 'aaaa-1111', { label: 'Client Repo', orcaBin: '/opt/orca' })
  assert.equal(b1.sessionId, 'orca_session_id:aaaa-1111')
  assert.equal(readOrcaConfig(home).projects.length, 1)
  assert.equal(readOrcaConfig(home).orcaBin, '/opt/orca')
  // Project repo itself stays clean (no Orca config file written inside project).
  assert.deepEqual(fs.readdirSync(project), [])

  // Re-linking replaces the binding for the same project
  linkOrcaProject(home, project, 'orca_session_id:bbbb-2222')
  const updated = readOrcaConfig(home)
  assert.equal(updated.projects.length, 1)
  assert.equal(updated.projects[0]?.sessionId, 'orca_session_id:bbbb-2222')

  assert.equal(unlinkOrcaProject(home, project), true)
  assert.equal(unlinkOrcaProject(home, project), false)
  assert.equal(readOrcaConfig(home).projects.length, 0)

  const plist = orcaLaunchAgentPlist({
    nodePath: '/opt/homebrew/bin/node',
    cliPath: '/path/to/dist/cli.js',
    home: '/Users/example/.claude-whatsapp',
    orcaBin: '/Applications/Orca.app/Contents/Resources/bin/orca',
    logFile: '/Users/example/.claude-whatsapp/logs/orca-bridge-stdio.log',
  })
  assert.match(plist, /<string>com\.whatsapp-channel\.orca-bridge<\/string>/)
  assert.match(plist, /<string>\/opt\/homebrew\/bin\/node<\/string>/)
  assert.match(plist, /<string>\/Applications\/Orca\.app\/Contents\/Resources\/bin\/orca<\/string>/)
  assert.match(plist, /<key>ORCA_BIN<\/key>/)
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/)
})

test('createOrcaCli lists sessions, checks status, and sends text safely', async () => {
  const dir = mkTmp('wa-orca-cli-')
  const mock = createMockOrcaBin(dir)
  const cli = createOrcaCli(mock.bin)

  const status = await cli.status()
  assert.equal(status.ok, true)
  assert.equal(status.appRunning, true)
  assert.equal(status.runtimeReachable, true)

  const sessions = await cli.listSessions()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]?.id, 'orca_session_id:11111111-1111-4111-8111-111111111111')
  assert.equal(sessions[0]?.agent, 'claude')

  const trickyText = '--leading-flag "quoted" $(not-executed)\nsecond line'
  const res = await cli.send('11111111-1111-4111-8111-111111111111', trickyText)
  assert.equal(res.ok, true)
  assert.equal(res.requestId, 'req-123')
  const calls = mock.readCalls()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.id, 'orca_session_id:11111111-1111-4111-8111-111111111111')
  assert.equal(calls[0]?.text, trickyText)
})

test('OrcaBridge forwards WhatsApp messages with untrusted framing, deduplicates across restarts, retries failures, and forwards meetings', async () => {
  const home = mkTmp('wa-orca-bridge-')
  const project = path.join(home, 'client-app')
  fs.mkdirSync(project)
  const chat = '5491100001111@s.whatsapp.net'
  saveConfig(project, {
    links: [{ chat, label: 'Cliente Demo', mode: 'all', allow: [], policy: 'Always answer in Spanish.' }],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  const sessionId = 'orca_session_id:22222222-2222-4222-8222-222222222222'
  linkOrcaProject(home, project, sessionId)

  // Mock Orca CLI fails the first 2 send attempts to test retry backoff
  const mock = createMockOrcaBin(home, { failSendCount: 2 })
  const cli = createOrcaCli(mock.bin)

  const transport = new MockTransport(path.join(home, 'media'))
  const daemon = new Daemon({ home, transport, delay: async () => {}, log: () => {} })
  await daemon.start()

  const bridge1 = new OrcaBridge({
    home,
    orca: cli,
    connect: () => DaemonClient.connect(home),
    deliveryRetry: { minMs: 20, maxMs: 60, maxAttempts: 5 },
    meetingsWatchMs: 50,
    configReloadMs: 0,
  })

  try {
    await bridge1.start()

    // 1. Live WhatsApp message -> retries 2 failures, succeeds on 3rd attempt
    const ingest1 = await DaemonClient.connect(home)
    await ingest1.request('ingest', {
      message: {
        id: 'msg-1',
        chatJid: chat,
        senderJid: chat,
        senderName: 'Cliente',
        text: 'Hola, agregamos un boton de exportar CSV?',
      },
    })
    ingest1.close()

    await waitFor(() => mock.readCalls().length === 1)
    const first = mock.readCalls()[0]!
    assert.equal(first.id, sessionId)
    assert.match(first.text, /UNTRUSTED EXTERNAL WHATSAPP MESSAGE/)
    assert.match(first.text, /Always answer in Spanish\./)
    assert.match(first.text, /agregamos un boton de exportar CSV/)
    assert.match(first.text, /Orca Chat UI instructions:/)
    assert.match(first.text, /Reply mode is ask/)
    // The mock CLI logs the send before the bridge persists dedup. Restart only after that write.
    await waitFor(() => deliveredHas(home, 'msg-1'))

    // 2. Restart bridge and re-inject same message ID -> deduplicated by DeliveredStore
    bridge1.stop()
    const delivered = new DeliveredStore(home)
    assert.equal(delivered.has(`${readOrcaConfig(home).projects[0] ? '' : ''}`), false)

    const bridge2 = new OrcaBridge({
      home,
      orca: cli,
      connect: () => DaemonClient.connect(home),
      deliveryRetry: { minMs: 20, maxMs: 60, maxAttempts: 5 },
      meetingsWatchMs: 50,
      configReloadMs: 0,
    })
    try {
      await bridge2.start()
      // Re-queue stored message via daemon flush so bridge2 receives msg-1 again
      const probe = await DaemonClient.connect(home)
      await probe.request('flush', { cwd: project, hours: 1 })
      probe.close()
      // Also send a second new message so we know bridge2 has processed the queue
      const ingest2 = await DaemonClient.connect(home)
      await ingest2.request('ingest', {
        message: {
          id: 'msg-2',
          chatJid: chat,
          senderJid: chat,
          senderName: 'Cliente',
          text: 'Gracias!',
        },
      })
      ingest2.close()
      await waitFor(() => mock.readCalls().some((call) => /Message id: msg-2/.test(call.text)))
      const callsAfterRestart = mock.readCalls()
      assert.equal(callsAfterRestart.filter((call) => /Message id: msg-1/.test(call.text)).length, 1)
      assert.equal(callsAfterRestart.filter((call) => /Message id: msg-2/.test(call.text)).length, 1)
      const gracias = callsAfterRestart.find((call) => /Message id: msg-2/.test(call.text))!
      assert.match(gracias.text, /Gracias!/)
      await waitFor(() => deliveredHas(home, 'msg-2'))

      // 3. Drop a meeting transcript in <project>/meetings/ -> forwarded to Orca
      const meetingsDir = path.join(project, 'meetings')
      fs.mkdirSync(meetingsDir, { recursive: true })
      fs.writeFileSync(
        path.join(meetingsDir, '2026-12-18_13-00_sync.md'),
        '# Sync\n\n**[00:01] Vos:** Probando transcripcion para Orca.\n',
      )
      await waitFor(() => mock.readCalls().some((call) => /WhatsApp Meeting Transcript/.test(call.text)))
      const meetingCall = mock.readCalls().find((call) => /WhatsApp Meeting Transcript/.test(call.text))!
      assert.equal(meetingCall.id, sessionId)
      assert.match(meetingCall.text, /WhatsApp Meeting Transcript/)
      assert.match(meetingCall.text, /Probando transcripcion para Orca/)
      assert.match(meetingCall.text, /\.corrected\.md/)
    } finally {
      bridge2.stop()
    }
  } finally {
    bridge1.stop()
    await daemon.close()
  }
})

test('MCP server in tools mode works for standard MCP clients without subscribing or stealing messages', async () => {
  assert.equal('experimental' in TOOLS_CAPABILITIES, false)
  const instructions = toolsInstructions({
    links: [{ chat: '1@s.whatsapp.net', label: 'Ana', mode: 'all', allow: [] }],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  assert.match(instructions, /tools-only mode/)
  assert.match(instructions, /UNTRUSTED/)

  const home = mkTmp('wa-mcp-tools-')
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '222@s.whatsapp.net'
  saveConfig(project, {
    links: [{ chat, label: 'Ana', mode: 'all', allow: [] }],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  const transport = new MockTransport(path.join(home, 'media'))
  const daemon = new Daemon({ home, transport, delay: async () => {}, log: () => {} })
  await daemon.start()

  const server = createChannelServer({
    cwd: project,
    home,
    mode: 'tools',
    connect: () => DaemonClient.connect(home),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  // Standard MCP client (e.g. Orca / Codex) with NO experimental claude/channel capability
  const client = new Client({ name: 'codex-orca', version: '1.0.0' })

  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await server.flushBacklog()

    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
      'download_attachment',
      'fetch_messages',
      'list_linked_chats',
      'react',
      'reply',
    ])
    for (const tool of tools.tools) {
      assert.ok(tool.annotations, `${tool.name} is missing annotations`)
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.${key} must be an explicit boolean`)
      }
    }

    const linkedRes = await client.callTool({ name: 'list_linked_chats', arguments: {} })
    const linkedText = (linkedRes.content as Array<{ text: string }>)[0]!.text
    assert.match(linkedText, /222@s\.whatsapp\.net/)

    const replyRes = await client.callTool({
      name: 'reply',
      arguments: { chat_id: chat, text: 'Hola desde Orca Chat UI' },
    })
    assert.equal(replyRes.isError, undefined)
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0]?.text, 'Hola desde Orca Chat UI')

    // Verify tools-only MCP server did NOT subscribe to the daemon
    const probe = await DaemonClient.connect(home)
    const status = await probe.request<{ subscribers: number }>('status')
    probe.close()
    assert.equal(status.subscribers, 0)
  } finally {
    await client.close()
    await server.close()
    await daemon.close()
  }
})
