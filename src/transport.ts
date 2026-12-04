import type { ChatRecord, InboundMessage, QuoteTarget, TransportStatus } from './types.js'

export type IngestKind = 'live' | 'history'

export type DownloadedMedia = {
  path: string
  mime: string
  bytes: number
}

/**
 * The daemon talks to WhatsApp only through this interface.
 * Tests and `demo` use the mock. A real login uses Baileys.
 */
export interface WhatsAppTransport {
  readonly mode: 'baileys' | 'mock'
  start(): Promise<void>
  stop(): Promise<void>
  onMessage(cb: (message: InboundMessage, kind: IngestKind) => void): void
  onChat(cb: (chat: ChatRecord) => void): void
  onStatus(cb: (status: TransportStatus) => void): void
  sendText(jid: string, text: string, quote?: QuoteTarget): Promise<{ id: string }>
  react(jid: string, emoji: string, quote: QuoteTarget): Promise<void>
  typing(jid: string, on: boolean): Promise<void>
  download(message: InboundMessage): Promise<DownloadedMedia>
  listGroups(): Promise<ChatRecord[]>
  selfIds(): string[]
  status(): TransportStatus
}