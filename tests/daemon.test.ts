import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DaemonClient } from '../src/client.ts'
import { saveConfig } from '../src/config.ts'
import { Daemon } from '../src/daemon.ts'
import { MockTransport } from '../src/mock-transport.ts'
import type { StoredMessage } from '../src/types.ts'

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-daemon-'))
  const projectA = path.join(home, 'a')
  const projectB = path.join(home, 'b')
  fs.mkdirSync(projectA)
  fs.mkdirSync(projectB)
  saveConfig(projectA, {
    links: [
      { chat: '111@s.whatsapp.net', label: 'Ana', mode: 'all', allow: ['111'] },
      { chat: '999@g.us', label: 'Grupo', mode: 'mentions', allow: [] },
    ],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  saveConfig(projectB, {
    links: [{ chat: '222@s.whatsapp.net', label: 'Beto', mode: 'all', allow: [] }],
    reply: 'auto',
    sendDelayMs: { min: 0, max: 0 },
  })
  const transport = new MockTransport(path.join(home, 'media'))
  const daemon = new Daemon({ home, transport, delay: async () => {}, log: () => {} })
  await daemon.start()
  return { home, projectA, projectB, transport, daemon }
}

test('routes live messages to the matching project and buffers them until ack', async () => {
  const ctx = await setup()
  try {
    const clientA = await DaemonClient.connect(ctx.home)
    const clientB = await DaemonClient.connect(ctx.home)
    const gotA: StoredMessage[] = []
    const gotB: StoredMessage[] = []
    clientA.onPush((message) => gotA.push(message))
    clientB.onPush((message) => gotB.push(message))
    await clientA.request('subscribe', { cwd: ctx.projectA, sessionId: 'a' })
    await clientB.request('subscribe', { cwd: ctx.projectB, sessionId: 'b' })

    await clientA.request('ingest', {
      message: { id: 'a1', chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net', senderName: 'Ana', text: 'hola' },
    })
    await clientA.request('ingest', {
      message: { id: 'nope', chatJid: '111@s.whatsapp.net', senderJid: '333@s.whatsapp.net', text: 'intruso' },
    })
    await clientA.request('ingest', {
      message: { id: 'b1', chatJid: '222@s.whatsapp.net', senderJid: '222@s.whatsapp.net', text: 'para beto' },
    })
    await clientA.request('ingest', {
      message: {
        id: 'g1',
        chatJid: '999@g.us',
        senderJid: '111@s.whatsapp.net',
        text: 'sin mencion',
        isGroup: true,
      },
    })
    await clientA.request('ingest', {
      message: {
        id: 'g2',
        chatJid: '999@g.us',
        senderJid: '111@s.whatsapp.net',
        text: 'con mencion',
        isGroup: true,
        mentionedJids: ['5491100000000@s.whatsapp.net'],
      },
    })
    await waitFor(() => gotA.length >= 2 && gotB.length >= 1)
    assert.deepEqual(gotA.map((message) => message.id).sort(), ['a1', 'g2'])
    assert.deepEqual(gotB.map((message) => message.id), ['b1'])

    clientA.close()
    const later = await DaemonClient.connect(ctx.home)
    const backlog = await later.request<{ backlog: StoredMessage[] }>('subscribe', { cwd: ctx.projectA, sessionId: 'a2' })
    assert.deepEqual(backlog.backlog.map((message) => message.id).sort(), ['a1', 'g2'])
    await later.request('ack', {
      ids: backlog.backlog.map((message) => ({ id: message.id, chatJid: message.chatJid })),
    })
    later.close()
    const afterAck = await DaemonClient.connect(ctx.home)
    const empty = await afterAck.request<{ backlog: StoredMessage[] }>('subscribe', { cwd: ctx.projectA, sessionId: 'a3' })
    assert.equal(empty.backlog.length, 0)
    afterAck.close()
    clientB.close()
  } finally {
    await ctx.daemon.close()
  }
})

test('reply and react stay inside linked chats and fetch hides blocked senders', async () => {
  const ctx = await setup()
  try {
    const client = await DaemonClient.connect(ctx.home)
    await client.request('subscribe', { cwd: ctx.projectA, sessionId: 's' })
    await client.request('ingest', {
      message: { id: 'a1', chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net', text: 'hola', hasMedia: true },
    })
    await client.request('ingest', {
      message: { id: 'hidden', chatJid: '111@s.whatsapp.net', senderJid: '333@s.whatsapp.net', text: 'secreto' },
    })
    await assert.rejects(
      client.request('reply', { cwd: ctx.projectA, chatJid: '555@s.whatsapp.net', text: 'no' }),
      /not linked/,
    )
    const sent = await client.request<{ id: string; delayedMs: number }>('reply', {
      cwd: ctx.projectA,
      chatJid: '111@s.whatsapp.net',
      text: 'voy',
      quoteId: 'a1',
    })
    assert.equal(sent.delayedMs, 0)
    assert.equal(ctx.transport.sent[0]?.text, 'voy')
    assert.equal(ctx.transport.sent[0]?.quote?.id, 'a1')
    assert.deepEqual(ctx.transport.typingLog.map((entry) => entry.on), [true, false])
    await client.request('react', { cwd: ctx.projectA, chatJid: '111@s.whatsapp.net', messageId: 'a1', emoji: '👍' })
    assert.equal(ctx.transport.reactions[0]?.emoji, '👍')
    await assert.rejects(
      client.request('react', { cwd: ctx.projectA, chatJid: '555@s.whatsapp.net', messageId: 'a1', emoji: '👍' }),
      /not linked/,
    )
    const history = await client.request<{ messages: { id: string }[] }>('fetch_messages', {
      cwd: ctx.projectA,
      chatJid: '111@s.whatsapp.net',
    })
    assert.deepEqual(history.messages.map((message) => message.id), ['a1', sent.id])
    const file = await client.request<{ path: string }>('download', {
      cwd: ctx.projectA,
      chatJid: '111@s.whatsapp.net',
      messageId: 'a1',
    })
    assert.equal(fs.existsSync(file.path), true)
    const summary = await client.request<{ pending: number }>('backlog_summary', { cwd: ctx.projectA })
    assert.equal(summary.pending, 1)
    client.close()
  } finally {
    await ctx.daemon.close()
  }
})

test('history is stored for a linked chat but not pushed', async () => {
  const ctx = await setup()
  try {
    const client = await DaemonClient.connect(ctx.home)
    const got: StoredMessage[] = []
    client.onPush((message) => got.push(message))
    await client.request('subscribe', { cwd: ctx.projectA, sessionId: 's' })
    await client.request('ingest', {
      kind: 'history',
      message: { id: 'old', chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net', text: 'ayer' },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(got.length, 0)
    const history = await client.request<{ messages: { id: string }[] }>('fetch_messages', {
      cwd: ctx.projectA,
      chatJid: '111@s.whatsapp.net',
    })
    assert.deepEqual(history.messages.map((message) => message.id), ['old'])
    client.close()
  } finally {
    await ctx.daemon.close()
  }
})

test('a bad token is rejected', async () => {
  const ctx = await setup()
  try {
    const net = await import('node:net')
    const { daemonSocketPath } = await import('../src/paths.ts')
    const socket = net.createConnection(daemonSocketPath(ctx.home))
    await new Promise((resolve) => socket.once('connect', resolve))
    const response = await new Promise<string>((resolve) => {
      socket.once('data', (chunk) => resolve(String(chunk)))
      socket.write(JSON.stringify({ id: '1', method: 'hello', params: { token: 'nope' } }) + '\n')
    })
    assert.match(response, /Bad daemon token/)
    socket.end()
  } finally {
    await ctx.daemon.close()
  }
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for daemon events')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}