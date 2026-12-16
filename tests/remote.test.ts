import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { connectOrStart, DaemonClient, spawnDaemon } from '../src/client.ts'
import { saveConfig } from '../src/config.ts'
import { Daemon } from '../src/daemon.ts'
import { createLogger } from '../src/log.ts'
import { createChannelServer, downloadRemote } from '../src/mcp.ts'
import { MockTransport } from '../src/mock-transport.ts'
import { lateHeader } from '../src/notify.ts'
import { clientSocketPath, daemonSocketPath, pidPath, projectConfigCachePath, remoteConfig, writeChannelFileConfig } from '../src/paths.ts'
import { exportProjectConfigs, launchAgentPlist, tunnelArgs } from '../src/remote.ts'
import { rememberProject } from '../src/paths.ts'

const ChannelNote = z.object({
  method: z.literal('notifications/claude/channel'),
  params: z.object({ content: z.string(), meta: z.record(z.string()).optional() }),
})

function tempHome(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function startDaemon(home: string, logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug' })): Promise<Daemon> {
  const daemon = new Daemon({ home, transport: new MockTransport(path.join(home, 'media')), delay: async () => {}, log: () => {}, logger })
  return daemon.start().then(() => daemon)
}

async function waitFor(predicate: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function ingest(home: string, message: Record<string, unknown>): Promise<void> {
  const probe = await DaemonClient.connect(home)
  await probe.request('ingest', { message })
  probe.close()
}

async function pendingFor(home: string, cwd: string): Promise<number> {
  const probe = await DaemonClient.connect(home)
  const status = await probe.request<{ projects: { cwd: string; pending: number }[] }>('status')
  probe.close()
  return status.projects.find((project) => project.cwd === path.resolve(cwd))?.pending ?? -1
}

test('the MCP reconnects after the daemon restarts and delivers the gap once, marked late', async () => {
  const home = tempHome('wa-recon-')
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '222@s.whatsapp.net'
  saveConfig(project, { links: [{ chat, label: 'Bruno', mode: 'all', allow: [] }], reply: 'ask', sendDelayMs: { min: 0, max: 0 } })
  let daemon = await startDaemon(home)
  const server = createChannelServer({ cwd: project, home, connect: () => DaemonClient.connect(home), reconnect: { minMs: 400, maxMs: 800 }, heartbeatMs: 60_000 })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  const notes: { content: string; meta?: Record<string, string> }[] = []
  client.setNotificationHandler(ChannelNote, async (notification) => {
    notes.push(notification.params)
  })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await server.flushBacklog()
    await ingest(home, { id: 'live1', chatJid: chat, senderJid: chat, senderName: 'Bruno', text: 'hola' })
    await waitFor(() => notes.length === 1)
    assert.doesNotMatch(notes[0]!.content, /Delivered late/)

    // Daemon dies (crash, sleep, tunnel drop). A new one comes up and a message lands before the session is back.
    await daemon.close('test')
    await waitFor(() => server.diagnostics().subscribed === false)
    daemon = await startDaemon(home)
    await ingest(home, { id: 'gap1', chatJid: chat, senderJid: chat, senderName: 'Bruno', text: 'mientras dormías', timestamp: Date.now() - 20 * 60_000 })
    await waitFor(() => notes.some((note) => note.meta?.message_id === 'gap1'))
    const gap = notes.filter((note) => note.meta?.message_id === 'gap1')
    assert.equal(gap.length, 1)
    assert.match(gap[0]!.content, /Delivered late/)
    assert.match(gap[0]!.content, /mientras dormías/)
    await waitFor(() => server.diagnostics().subscribed === true)
    assert.equal(server.diagnostics().reconnects, 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(await pendingFor(home, project), 0)

    // A live message after the reconnect arrives normally, no duplicates of earlier ones.
    await ingest(home, { id: 'live2', chatJid: chat, senderJid: chat, senderName: 'Bruno', text: 'ya está' })
    await waitFor(() => notes.some((note) => note.meta?.message_id === 'live2'))
    assert.equal(notes.length, 3)
  } finally {
    await client.close()
    await daemon.close()
  }
})

test('the MCP keeps retrying while the daemon is down at startup, then gets the backlog', async () => {
  const home = tempHome('wa-recon2-')
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '333@s.whatsapp.net'
  saveConfig(project, { links: [{ chat, label: 'Caro', mode: 'all', allow: [] }], reply: 'ask', sendDelayMs: { min: 0, max: 0 } })
  const server = createChannelServer({ cwd: project, home, connect: () => DaemonClient.connect(home, 200), reconnect: { minMs: 30, maxMs: 120 }, heartbeatMs: 60_000 })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  const notes: { content: string; meta?: Record<string, string> }[] = []
  client.setNotificationHandler(ChannelNote, async (notification) => {
    notes.push(notification.params)
  })
  let daemon: Daemon | null = null
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await assert.rejects(server.flushBacklog())
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.ok(Number(server.diagnostics().reconnectAttempt) >= 1)
    // The daemon comes up later with a message already pending for this project.
    rememberProject(home, project)
    daemon = await startDaemon(home)
    await ingest(home, { id: 'old1', chatJid: chat, senderJid: chat, text: 'te escribí antes', timestamp: Date.now() - 3 * 60 * 60_000 })
    await waitFor(() => notes.some((note) => note.meta?.message_id === 'old1'))
    assert.equal(notes.filter((note) => note.meta?.message_id === 'old1').length, 1)
  } finally {
    await client.close()
    await daemon?.close()
  }
})

test('late header only for messages that waited more than a minute', () => {
  const now = Date.parse('2026-12-16T18:00:00Z')
  assert.equal(lateHeader(now - 20_000, now), null)
  const header = lateHeader(now - 45 * 60_000, now)
  assert.match(header ?? '', /Delivered late/)
  assert.match(header ?? '', /14:15/)
  assert.match(header ?? '', /45 min/)
})

test('remote mode: socket from env or config.json, and no local daemon is ever spawned', async () => {
  const home = tempHome('wa-remote-')
  assert.equal(remoteConfig(home), null)
  assert.equal(clientSocketPath(home), daemonSocketPath(home))
  writeChannelFileConfig(home, { mode: 'remote', socket: path.join(home, 'r.sock'), host: 'vps', remoteSocket: '/srv/x/daemon.sock' })
  assert.deepEqual(remoteConfig(home), { socket: path.join(home, 'r.sock'), host: 'vps', remoteSocket: '/srv/x/daemon.sock', source: 'file' })
  assert.equal(clientSocketPath(home), path.join(home, 'r.sock'))
  await assert.rejects(connectOrStart({ home, timeoutMs: 300 }), /Remote WhatsApp daemon unreachable/)
  assert.throws(() => spawnDaemon({ home, mock: true }), /Refusing to start a local daemon/)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(fs.existsSync(pidPath(home)), false)
  writeChannelFileConfig(home, { mode: 'local', host: 'vps' })
  assert.equal(remoteConfig(home), null)
  const previous = process.env.WHATSAPP_CHANNEL_SOCKET
  process.env.WHATSAPP_CHANNEL_SOCKET = path.join(home, 'env.sock')
  try {
    assert.equal(remoteConfig(home)?.source, 'env')
    assert.equal(clientSocketPath(home), path.join(home, 'env.sock'))
  } finally {
    if (previous === undefined) delete process.env.WHATSAPP_CHANNEL_SOCKET
    else process.env.WHATSAPP_CHANNEL_SOCKET = previous
  }
})

test('a daemon on another machine routes with the links file the client sends', async () => {
  const home = tempHome('wa-cache-')
  const daemon = await startDaemon(home)
  const cwd = '/Users/someone/projects/not-on-this-machine'
  const chat = '444@s.whatsapp.net'
  const links = JSON.stringify({ links: [{ chat, label: 'Dani', mode: 'all', allow: [] }], reply: 'auto' })
  try {
    const client = await DaemonClient.connect(home)
    await client.request('register_project', { cwd, links })
    assert.equal(fs.existsSync(projectConfigCachePath(home, cwd)), true)
    await client.request('ingest', { message: { id: 'c1', chatJid: chat, senderJid: chat, text: 'hola' } })
    const status = await client.request<{ projects: { cwd: string; links: number; pending: number; reply: string }[] }>('status')
    const view = status.projects.find((project) => project.cwd === cwd)
    assert.deepEqual({ links: view?.links, pending: view?.pending, reply: view?.reply }, { links: 1, pending: 1, reply: 'auto' })
    const sub = await client.request<{ backlog: { id: string; linkChat?: string }[] }>('subscribe', { cwd, links })
    assert.equal(sub.backlog[0]?.linkChat, chat)
    await client.request('register_project', { cwd, links: null })
    assert.equal(fs.existsSync(projectConfigCachePath(home, cwd)), false)
    await assert.rejects(client.request('register_project', { cwd, links: '{"links": "nope"}' }).then(() => {
      if (!fs.existsSync(projectConfigCachePath(home, cwd))) throw new Error('rejected config is not cached')
    }), /not cached/)
    client.close()
  } finally {
    await daemon.close()
  }
})

test('clients attach the project links file to requests, and export-configs prepares the cache', async () => {
  const home = tempHome('wa-attach-')
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '555@s.whatsapp.net'
  saveConfig(project, { links: [{ chat, label: 'Eli', mode: 'all', allow: [] }], reply: 'ask', sendDelayMs: { min: 0, max: 0 } })
  rememberProject(home, project)
  const exported = exportProjectConfigs(home)
  assert.equal(exported.length, 1)
  const cached = JSON.parse(fs.readFileSync(projectConfigCachePath(home, project), 'utf8')) as { links: string }
  assert.equal(JSON.parse(cached.links).links[0].chat, chat)
})

test('download over the socket copies media bytes to a local cache (remote mode)', async () => {
  const home = tempHome('wa-media-')
  const local = tempHome('wa-media-local-')
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '666@s.whatsapp.net'
  saveConfig(project, { links: [{ chat, label: 'Fede', mode: 'all', allow: [] }], reply: 'ask', sendDelayMs: { min: 0, max: 0 } })
  rememberProject(home, project)
  const daemon = await startDaemon(home)
  try {
    await ingest(home, { id: 'm1', chatJid: chat, senderJid: chat, text: 'audio', hasMedia: true, mediaKind: 'audio', mediaMime: 'audio/ogg' })
    const client = await DaemonClient.connect(home)
    const direct = await client.request<{ path: string }>('download', { cwd: project, chatJid: chat, messageId: 'm1' })
    const saved = await downloadRemote(client, local, project, chat, 'm1')
    assert.ok(saved.path.startsWith(path.join(local, 'media', 'remote')))
    assert.deepEqual(fs.readFileSync(saved.path), fs.readFileSync(direct.path))
    await assert.rejects(client.request('read_media', { cwd: project, chatJid: 'stranger@s.whatsapp.net', messageId: 'm1' }), /not linked/)
    client.close()
  } finally {
    await daemon.close()
  }
})

test('logs_tail returns the daemon log lines for a client on another machine', async () => {
  const home = tempHome('wa-logs-')
  const daemon = await startDaemon(home)
  try {
    const client = await DaemonClient.connect(home)
    const result = await client.request<{ entries: { event: string }[] }>('logs_tail', { events: ['daemon_listening'], lines: 10 })
    assert.ok(result.entries.some((entry) => entry.event === 'daemon_listening'))
    const pong = await client.request<{ pong: boolean }>('ping')
    assert.equal(pong.pong, true)
    client.close()
  } finally {
    await daemon.close()
  }
})

test('the tunnel LaunchAgent keeps ssh alive with the forwarding options', () => {
  const args = tunnelArgs('root@vps', '/Users/me/.claude-whatsapp/remote.sock', '/opt/whatsapp-claude-mcp/state/daemon.sock')
  for (const option of ['ExitOnForwardFailure=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'StreamLocalBindUnlink=yes', 'BatchMode=yes']) {
    assert.ok(args.includes(option), option)
  }
  assert.ok(args.includes('/Users/me/.claude-whatsapp/remote.sock:/opt/whatsapp-claude-mcp/state/daemon.sock'))
  assert.equal(args.at(-1), 'root@vps')
  const plist = launchAgentPlist('/usr/bin/ssh', args, '/tmp/a&b.log')
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(plist, /<string>\/usr\/bin\/ssh<\/string>/)
  assert.match(plist, /a&amp;b\.log/)
})
