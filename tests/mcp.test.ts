import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { DaemonClient } from '../src/client.ts'
import { saveConfig } from '../src/config.ts'
import { Daemon } from '../src/daemon.ts'
import { CHANNEL_CAPABILITIES, channelInstructions, createChannelServer, TOOLS } from '../src/mcp.ts'
import { MockTransport } from '../src/mock-transport.ts'

const ChannelNote = z.object({
  method: z.literal('notifications/claude/channel'),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string()).optional(),
  }),
})

const TOOL_ANNOTATIONS = {
  reply: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  react: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  fetch_messages: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_linked_chats: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  download_attachment: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
} as const

const ANNOTATION_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const

function assertExplicitBooleanAnnotations(
  tools: { name: string; annotations?: Record<string, unknown> }[],
): void {
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(TOOL_ANNOTATIONS).sort())
  for (const tool of tools) {
    const expected = TOOL_ANNOTATIONS[tool.name as keyof typeof TOOL_ANNOTATIONS]
    assert.ok(expected, `unexpected tool ${tool.name}`)
    assert.ok(tool.annotations, `${tool.name} is missing annotations`)
    for (const key of ANNOTATION_KEYS) {
      assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.${key} must be an explicit boolean`)
      assert.equal(tool.annotations[key], expected[key], `${tool.name}.${key}`)
    }
  }
}

test('every MCP tool declares all four annotation hints as explicit booleans', () => {
  assertExplicitBooleanAnnotations(TOOLS)
})

test('channel capability is declared and permission relay is not', () => {
  assert.deepEqual(CHANNEL_CAPABILITIES.experimental['claude/channel'], {})
  assert.equal('claude/channel/permission' in CHANNEL_CAPABILITIES.experimental, false)
  const instructions = channelInstructions({
    links: [{ chat: '1@s.whatsapp.net', label: 'Ana', mode: 'all', allow: [] }],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  assert.match(instructions, /UNTRUSTED/)
  assert.match(instructions, /reply tool/)
  assert.match(instructions, /does not relay permission/)
})

test('the MCP server pushes a channel notification and rejects an unlinked reply', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcp-'))
  const project = path.join(home, 'project')
  fs.mkdirSync(project)
  const chat = '111@s.whatsapp.net'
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
    connect: () => DaemonClient.connect(home),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  const notes: { content?: string; meta?: Record<string, string> }[] = []
  client.setNotificationHandler(ChannelNote, async (notification) => {
    notes.push(notification.params)
  })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await server.flushBacklog()
    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      'download_attachment',
      'fetch_messages',
      'list_linked_chats',
      'react',
      'reply',
    ])
    assertExplicitBooleanAnnotations(tools.tools)
    const probe = await DaemonClient.connect(home)
    await probe.request('ingest', {
      message: { id: 'n1', chatJid: chat, senderJid: chat, senderName: 'Ana', text: 'necesito el logo más grande' },
    })
    probe.close()
    await waitFor(() => notes.length > 0)
    assert.match(notes[0]?.content ?? '', /UNTRUSTED EXTERNAL WHATSAPP MESSAGE/)
    assert.match(notes[0]?.content ?? '', /logo más grande/)
    assert.equal(notes[0]?.meta?.chat_id, chat)
    const reply = await client.callTool({ name: 'reply', arguments: { chat_id: chat, text: 'listo' } })
    assert.match(JSON.stringify(reply), /sent/)
    const refused = await client.callTool({ name: 'reply', arguments: { chat_id: 'stranger@s.whatsapp.net', text: 'hola' } })
    assert.equal(refused.isError, true)
    assert.match(JSON.stringify(refused), /not linked/)
  } finally {
    await client.close()
    await daemon.close()
  }
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for channel notification')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}