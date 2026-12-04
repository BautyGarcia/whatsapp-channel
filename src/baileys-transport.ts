import fs from 'node:fs'
import path from 'node:path'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import type { ChatRecord, InboundMessage, QuoteTarget, TransportStatus } from './types.js'
import type { DownloadedMedia, IngestKind, WhatsAppTransport } from './transport.js'
import { isGroupJid, isIgnoredChat } from './jid.js'

export type BaileysTransportOptions = {
  authDirectory: string
  mediaDirectory: string
  /** Print the QR (or pairing code) on stderr. Login uses this; a background daemon does not. */
  printQr?: boolean
  /** Digits only, country code included. Requests a pairing code instead of a QR. */
  pairingPhone?: string
  log?: (line: string) => void
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Linked-device connection. Auth lives in the user directory.
 * Reconnects with exponential backoff unless WhatsApp logged the device out.
 */
export class BaileysTransport implements WhatsAppTransport {
  readonly mode = 'baileys' as const
  private sock: WASocket | null = null
  private running = false
  private messageHandler: ((message: InboundMessage, kind: IngestKind) => void) | null = null
  private chatHandler: ((chat: ChatRecord) => void) | null = null
  private statusHandler: ((status: TransportStatus) => void) | null = null
  private current: TransportStatus = { state: 'close', selfIds: [] }
  private attempt = 0
  private connectDone: ((reason: 'reconnect' | 'logged_out' | 'stopped') => void) | null = null
  private readonly recent = new Map<string, WAMessage>()
  private readonly logger = pino({ level: process.env.WHATSAPP_CHANNEL_LOG_LEVEL ?? 'silent' })

  constructor(private readonly options: BaileysTransportOptions) {}

  async start(): Promise<void> {
    this.running = true
    while (this.running) {
      const reason = await this.connectOnce()
      if (!this.running || reason === 'stopped') break
      if (reason === 'logged_out') {
        this.log('WhatsApp logged this device out. Run `whatsapp-channel login` again.')
        break
      }
      const wait = Math.min(60_000, 1000 * 2 ** this.attempt)
      this.attempt += 1
      this.log(`connection closed (${reason}); reconnecting in ${wait}ms`)
      this.publish({ state: 'close', detail: reason, selfIds: this.current.selfIds })
      await sleep(wait)
    }
  }

  async stop(): Promise<void> {
    this.running = false
    const sock = this.sock
    this.sock = null
    sock?.end(undefined)
    this.connectDone?.('stopped')
    this.connectDone = null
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

  async sendText(jid: string, text: string, quote?: QuoteTarget): Promise<{ id: string }> {
    const sock = this.requireSocket()
    const quoted = quote ? buildQuoted(jid, quote) : undefined
    const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined)
    const id = sent?.key?.id
    if (!id) throw new Error('WhatsApp accepted the socket write but returned no message id.')
    return { id }
  }

  async react(jid: string, emoji: string, quote: QuoteTarget): Promise<void> {
    const sock = this.requireSocket()
    const key = messageKey(jid, quote)
    await sock.sendMessage(jid, { react: { text: emoji, key } })
  }

  async typing(jid: string, on: boolean): Promise<void> {
    const sock = this.requireSocket()
    await sock.sendPresenceUpdate(on ? 'composing' : 'paused', jid)
  }

  async download(message: InboundMessage): Promise<DownloadedMedia> {
    const sock = this.requireSocket()
    if (!message.rawMessage) throw new Error('This message has no stored media payload to download.')
    const raw = message.rawMessage as WAMessage
    const buffer = await downloadMediaMessage(raw, 'buffer', {}, {
      logger: this.logger,
      reuploadRequest: (msg) => sock.updateMediaMessage(msg),
    })
    fs.mkdirSync(this.options.mediaDirectory, { recursive: true })
    const ext = extensionFor(message.mediaMime, message.mediaKind)
    const file = path.join(this.options.mediaDirectory, `${safeFile(message.id)}${ext}`)
    fs.writeFileSync(file, buffer)
    return { path: file, mime: message.mediaMime ?? 'application/octet-stream', bytes: buffer.length }
  }

  async listGroups(): Promise<ChatRecord[]> {
    const sock = this.requireSocket()
    const groups = await sock.groupFetchAllParticipating()
    return Object.values(groups).map((group) => ({
      jid: group.id,
      name: group.subject ?? null,
      isGroup: true,
      lastMessageAt: null,
      preview: null,
    }))
  }

  private async connectOnce(): Promise<'reconnect' | 'logged_out' | 'stopped'> {
    fs.mkdirSync(this.options.authDirectory, { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDirectory)
    if (!this.running) return 'stopped'
    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, this.logger),
      },
      logger: this.logger,
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key) => {
        const found = key.id ? this.recent.get(key.id) : undefined
        return found?.message ?? undefined
      },
    })
    this.sock = sock
    if (!this.running) {
      sock.end(undefined)
      return 'stopped'
    }
    this.publish({ state: 'connecting', selfIds: this.current.selfIds })

    sock.ev.on('creds.update', saveCreds)
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      const kind: IngestKind = type === 'notify' ? 'live' : 'history'
      for (const message of messages) this.consume(message, kind)
    })
    sock.ev.on('messaging-history.set', ({ messages, chats, contacts }) => {
      for (const chat of chats ?? []) this.noteConversation(chat)
      for (const contact of contacts ?? []) this.noteContact(contact)
      for (const message of messages ?? []) this.consume(message, 'history')
    })
    sock.ev.on('chats.upsert', (chats) => {
      for (const chat of chats) this.noteConversation(chat)
    })
    sock.ev.on('chats.update', (chats) => {
      for (const chat of chats) this.noteConversation(chat)
    })
    sock.ev.on('contacts.upsert', (contacts) => {
      for (const contact of contacts) this.noteContact(contact)
    })
    sock.ev.on('contacts.update', (contacts) => {
      for (const contact of contacts) this.noteContact(contact)
    })

    if (this.options.pairingPhone && !state.creds.registered) {
      try {
        const code = await sock.requestPairingCode(this.options.pairingPhone)
        this.publish({ state: 'pairing', pairingCode: code, selfIds: this.current.selfIds })
        this.log(`Pairing code: ${code}`)
      } catch (error) {
        this.log(`Pairing code failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (!this.running) return 'stopped'
    return await new Promise((resolve) => {
      this.connectDone = resolve
      if (!this.running) {
        resolve('stopped')
        return
      }
      sock.ev.on('connection.update', (update) => {
        if (update.qr && !this.options.pairingPhone) {
          this.publish({ state: 'qr', qr: update.qr, selfIds: this.current.selfIds })
          if (this.options.printQr) {
            this.log('Scan this QR in WhatsApp → Linked devices.')
            qrcode.generate(update.qr, { small: true })
          } else {
            this.log('QR ready. Run `whatsapp-channel login` to display it.')
          }
        }
        if (update.connection === 'open') {
          this.attempt = 0
          const selfIds = collectSelfIds(sock)
          this.publish({ state: 'open', selfIds, detail: 'connected' })
          this.log(`connected as ${selfIds.join(', ') || 'unknown'}`)
          void this.refreshGroups()
        }
        if (update.connection === 'close') {
          const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
          const loggedOut = code === DisconnectReason.loggedOut
          resolve(loggedOut ? 'logged_out' : 'reconnect')
        }
      })
    })
  }

  private consume(message: WAMessage, kind: IngestKind): void {
    if (message.key?.id) {
      this.recent.set(message.key.id, message)
      if (this.recent.size > 200) {
        const oldest = this.recent.keys().next().value
        if (oldest) this.recent.delete(oldest)
      }
    }
    const parsed = extractBaileysMessage(message)
    if (!parsed) return
    this.chatHandler?.({
      jid: parsed.chatJid,
      name: parsed.isGroup || parsed.fromMe ? null : parsed.senderName,
      isGroup: parsed.isGroup,
      lastMessageAt: parsed.timestamp,
      preview: null,
    })
    this.messageHandler?.(parsed, kind)
  }

  private noteChat(jid: string | null | undefined, name: string | null, isGroup: boolean, lastMessageAt: number | null | undefined, preview: string | null): void {
    if (!jid || isIgnoredChat(jid)) return
    this.chatHandler?.({
      jid,
      name,
      isGroup,
      lastMessageAt: lastMessageAt ?? null,
      preview,
    })
  }

  private noteConversation(chat: {
    id?: string | null
    name?: string | null
    displayName?: string | null
    conversationTimestamp?: unknown
    lastMsgTimestamp?: unknown
    pnJid?: string | null
    lidJid?: string | null
  }): void {
    const name = nonEmpty(chat.name) ?? nonEmpty(chat.displayName)
    const timestamp = optionalMillis(chat.conversationTimestamp ?? chat.lastMsgTimestamp)
    const ids = [chat.id, chat.pnJid, chat.lidJid]
    for (const id of ids) this.noteChat(id, name, isGroupJid(id ?? ''), timestamp, null)
  }

  private noteContact(contact: {
    id?: string | null
    lid?: string | null
    phoneNumber?: string | null
    name?: string | null
    notify?: string | null
  }): void {
    const name = nonEmpty(contact.name) ?? nonEmpty(contact.notify)
    const ids = [
      contact.id,
      withDomain(contact.lid, 'lid'),
      withDomain(contact.phoneNumber, 's.whatsapp.net'),
    ]
    for (const id of ids) this.noteChat(id, name, isGroupJid(id ?? ''), null, null)
  }

  private async refreshGroups(): Promise<void> {
    try {
      const groups = await this.listGroups()
      for (const group of groups) this.chatHandler?.(group)
    } catch (error) {
      this.log(`group list failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private requireSocket(): WASocket {
    if (!this.sock || this.current.state !== 'open') {
      throw new Error('WhatsApp is not connected. Run `whatsapp-channel login` and then `whatsapp-channel daemon`.')
    }
    return this.sock
  }

  private publish(status: TransportStatus): void {
    this.current = status
    this.statusHandler?.(status)
  }

  private log(line: string): void {
    this.options.log?.(`[baileys] ${line}`)
  }
}

export function extractBaileysMessage(message: WAMessage): InboundMessage | null {
  const key = message.key ?? {}
  const chatJid = key.remoteJid ?? ''
  const id = key.id ?? ''
  if (!chatJid || !id || isIgnoredChat(chatJid)) return null
  const content = extractMessageContent(message.message) as Record<string, ContentNode> | undefined
  if (!content) return null
  const mediaKind = detectMedia(content)
  const text = extractText(content)
  const reaction = content.reactionMessage?.text
  let body = text
  if (!body && typeof reaction === 'string') body = `[reaction] ${reaction}`.trim()
  if (!body && mediaKind) body = `[${mediaKind}]`
  if (!body) return null
  const context = contextInfo(content)
  const mentioned = Array.isArray(context?.mentionedJid) ? context.mentionedJid.filter((item) => typeof item === 'string') : []
  const isGroup = isGroupJid(chatJid)
  const senderJid = isGroup ? (key.participant || chatJid) : chatJid
  const senderPn = (isGroup ? key.participantAlt : key.remoteJidAlt) ?? null
  return {
    id,
    chatJid,
    senderJid,
    senderPn,
    senderName: message.pushName ?? null,
    body,
    timestamp: toMillis(message.messageTimestamp),
    fromMe: Boolean(key.fromMe),
    isGroup,
    mentionedJids: mentioned,
    hasMedia: Boolean(mediaKind),
    mediaKind,
    mediaMime: mimeOf(content, mediaKind),
    quoteId: typeof context?.stanzaId === 'string' ? context.stanzaId : null,
    rawKey: {
      remoteJid: chatJid,
      id,
      fromMe: Boolean(key.fromMe),
      ...(key.participant ? { participant: key.participant } : {}),
    },
    rawMessage: message,
  }
}

type ContentNode = {
  text?: string
  caption?: string
  mimetype?: string
  contextInfo?: { mentionedJid?: string[]; stanzaId?: string }
  selectedDisplayText?: string
  title?: string
}

function extractText(content: Record<string, ContentNode>): string {
  return (
    asString(content.conversation) ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  )
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function detectMedia(content: Record<string, ContentNode>): string | null {
  if (content.imageMessage) return 'image'
  if (content.videoMessage) return 'video'
  if (content.audioMessage) return 'audio'
  if (content.documentMessage) return 'document'
  if (content.stickerMessage) return 'sticker'
  return null
}

function mimeOf(content: Record<string, ContentNode>, kind: string | null): string | null {
  if (!kind) return null
  const node = content[`${kind}Message`]
  return node?.mimetype ?? null
}

function contextInfo(content: Record<string, ContentNode>): ContentNode['contextInfo'] | undefined {
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.audioMessage?.contextInfo
  )
}

function nonEmpty(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function withDomain(value: string | null | undefined, domain: 'lid' | 's.whatsapp.net'): string | null {
  const trimmed = nonEmpty(value)
  if (!trimmed) return null
  if (trimmed.includes('@')) return trimmed
  return `${trimmed}@${domain}`
}

function optionalMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 10_000_000_000 ? value : value * 1000
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = Number(value)
    return n > 10_000_000_000 ? n : n * 1000
  }
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    const n = (value as { toNumber: () => number }).toNumber()
    return n > 10_000_000_000 ? n : n * 1000
  }
  return null
}

function toMillis(value: WAMessage['messageTimestamp']): number {
  if (typeof value === 'number') return value > 10_000_000_000 ? value : value * 1000
  if (value && typeof value === 'object' && 'toNumber' in value && typeof value.toNumber === 'function') {
    const n = value.toNumber()
    return n > 10_000_000_000 ? n : n * 1000
  }
  return Date.now()
}

function collectSelfIds(sock: WASocket): string[] {
  const ids = new Set<string>()
  const user = sock.user
  if (user?.id) ids.add(user.id)
  if (user?.lid) ids.add(user.lid)
  const me = sock.authState.creds.me
  if (me?.id) ids.add(me.id)
  const lid = (me as { lid?: string } | undefined)?.lid
  if (lid) ids.add(lid)
  return [...ids]
}

function messageKey(jid: string, quote: QuoteTarget): { remoteJid: string; id: string; fromMe: boolean; participant?: string } {
  if (quote.rawKeyJson) {
    try {
      const parsed = JSON.parse(quote.rawKeyJson) as { remoteJid?: string; id?: string; fromMe?: boolean; participant?: string }
      if (parsed.id) {
        return {
          remoteJid: parsed.remoteJid ?? jid,
          id: parsed.id,
          fromMe: Boolean(parsed.fromMe),
          ...(parsed.participant ? { participant: parsed.participant } : {}),
        }
      }
    } catch {
      // Fall through to a reconstructed key.
    }
  }
  return {
    remoteJid: jid,
    id: quote.id,
    fromMe: quote.fromMe,
    ...(quote.senderJid && quote.senderJid !== jid ? { participant: quote.senderJid } : {}),
  }
}

function buildQuoted(jid: string, quote: QuoteTarget): WAMessage {
  const key = messageKey(jid, quote)
  return { key, message: { conversation: quote.body } }
}

function extensionFor(mime: string | null, kind: string | null): string {
  if (mime === 'image/jpeg') return '.jpg'
  if (mime === 'image/png') return '.png'
  if (mime === 'image/webp') return '.webp'
  if (mime === 'video/mp4') return '.mp4'
  if (mime === 'audio/ogg' || mime?.includes('ogg')) return '.ogg'
  if (mime === 'application/pdf') return '.pdf'
  if (kind === 'image') return '.jpg'
  if (kind === 'video') return '.mp4'
  if (kind === 'audio') return '.ogg'
  if (kind === 'sticker') return '.webp'
  return '.bin'
}

function safeFile(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
}