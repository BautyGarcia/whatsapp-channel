import fs from 'node:fs'
import path from 'node:path'
import type { ChatRecord, InboundMessage, QuoteTarget, TransportStatus } from './types.js'
import type { DownloadedMedia, IngestKind, WhatsAppTransport } from './transport.js'

export type SentText = { jid: string; text: string; quote?: QuoteTarget; id: string }
export type SentReact = { jid: string; emoji: string; quote: QuoteTarget }

/** In-memory WhatsApp stand-in. `inject` is how tests and `mock-ingest` deliver messages. */
export class MockTransport implements WhatsAppTransport {
  readonly mode = 'mock' as const
  readonly sent: SentText[] = []
  readonly reactions: SentReact[] = []
  readonly typingLog: { jid: string; on: boolean }[] = []
  private messageHandler: ((message: InboundMessage, kind: IngestKind) => void) | null = null
  private chatHandler: ((chat: ChatRecord) => void) | null = null
  private statusHandler: ((status: TransportStatus) => void) | null = null
  private current: TransportStatus
  private seq = 1
  private stopped: (() => void) | null = null
  private readonly groups: ChatRecord[] = []

  constructor(private readonly mediaDirectory: string, selfIds: string[] = ['5491100000000@s.whatsapp.net']) {
    this.current = { state: 'close', selfIds }
  }

  async start(): Promise<void> {
    this.current = { ...this.current, state: 'open', detail: 'mock' }
    this.statusHandler?.(this.current)
    await new Promise<void>((resolve) => {
      this.stopped = resolve
    })
  }

  async stop(): Promise<void> {
    this.current = { ...this.current, state: 'close', detail: 'stopped' }
    this.statusHandler?.(this.current)
    this.stopped?.()
    this.stopped = null
  }

  onMessage(cb: (message: InboundMessage, kind: IngestKind) => void): void {
    this.messageHandler = cb
  }

  onChat(cb: (chat: ChatRecord) => void): void {
    this.chatHandler = cb
  }

  onStatus(cb: (status: TransportStatus) => void): void {
    this.statusHandler = cb
  }

  status(): TransportStatus {
    return this.current
  }

  selfIds(): string[] {
    return this.current.selfIds
  }

  inject(message: InboundMessage, kind: IngestKind = 'live'): void {
    this.chatHandler?.({
      jid: message.chatJid,
      name: message.senderName,
      isGroup: message.isGroup,
      lastMessageAt: message.timestamp,
      preview: null,
    })
    this.messageHandler?.(message, kind)
  }

  addGroup(chat: ChatRecord): void {
    this.groups.push(chat)
    this.chatHandler?.(chat)
  }

  async sendText(jid: string, text: string, quote?: QuoteTarget): Promise<{ id: string }> {
    const id = `mock-${this.seq++}`
    this.sent.push({ jid, text, quote, id })
    return { id }
  }

  async react(jid: string, emoji: string, quote: QuoteTarget): Promise<void> {
    this.reactions.push({ jid, emoji, quote })
  }

  async typing(jid: string, on: boolean): Promise<void> {
    this.typingLog.push({ jid, on })
  }

  async download(message: InboundMessage): Promise<DownloadedMedia> {
    fs.mkdirSync(this.mediaDirectory, { recursive: true })
    const file = path.join(this.mediaDirectory, `${message.id}.txt`)
    const body = `mock attachment for ${message.id}\n${message.body}\n`
    fs.writeFileSync(file, body)
    return { path: file, mime: message.mediaMime ?? 'text/plain', bytes: Buffer.byteLength(body) }
  }

  async listGroups(): Promise<ChatRecord[]> {
    return [...this.groups]
  }
}