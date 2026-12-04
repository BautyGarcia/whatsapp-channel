import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Daemon } from './daemon.js'
import { MockTransport } from './mock-transport.js'
import { formatNotification } from './notify.js'
import { saveConfig } from './config.js'
import { DaemonClient } from './client.js'
import type { StoredMessage } from './types.js'

export type DemoResult = {
  home: string
  project: string
  notification: ReturnType<typeof formatNotification>
  reply: unknown
}

/** Run a full mock round-trip in a temp directory. No WhatsApp connection. */
export async function runDemo(options?: { home?: string; project?: string }): Promise<DemoResult> {
  const home = options?.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wa-demo-'))
  const project = options?.project ?? path.join(home, 'project')
  fs.mkdirSync(project, { recursive: true })
  const chat = '5491111111111@s.whatsapp.net'
  saveConfig(project, {
    links: [{ chat, label: 'Cliente X', mode: 'all', allow: ['5491122222222'] }],
    reply: 'ask',
    sendDelayMs: { min: 0, max: 0 },
  })
  const transport = new MockTransport(path.join(home, 'media'))
  const daemon = new Daemon({
    home,
    transport,
    delay: async () => {},
    log: () => {},
  })
  await daemon.start()
  try {
    const client = await DaemonClient.connect(home, 2000)
    const received: StoredMessage[] = []
    client.onPush((message) => received.push(message))
    await client.request('subscribe', { cwd: project, sessionId: 'demo' })
    await client.request('ingest', {
      message: {
        id: 'demo-1',
        chatJid: chat,
        senderJid: '5491122222222@s.whatsapp.net',
        senderName: 'Ana',
        text: 'Hola, ¿podemos cambiar el color del botón?',
        timestamp: Date.now(),
      },
    })
    const deadline = Date.now() + 2000
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const message = received[0]
    if (!message) throw new Error('Demo message was not delivered.')
    const notification = formatNotification(message, {
      chat: chat,
      label: 'Cliente X',
      mode: 'all',
      allow: ['5491122222222'],
    })
    const reply = await client.request('reply', {
      cwd: project,
      chatJid: chat,
      text: 'Hola Ana, sí. Lo dejo en el verde del sitio.',
    })
    client.close()
    return { home, project, notification, reply }
  } finally {
    await daemon.close()
  }
}