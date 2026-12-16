import fs from 'node:fs'
import path from 'node:path'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import type { ChatRecord, InboundMessage, QuoteTarget, TransportStatus } from './types.js'
import type { DownloadedMedia, IngestKind, WhatsAppTransport } from './transport.js'
import { isGroupJid, isIgnoredChat } from './jid.js'
import { nullLogger, redact, type Logger } from './log.js'

export type BaileysTransportOptions = {
  authDirectory: string
  mediaDirectory: string
  /** Print the QR (or pairing code) on stderr. Login uses this; a background daemon does not. */
  printQr?: boolean
  /** Digits only, country code included. Requests a pairing code instead of a QR. */
  pairingPhone?: string
  log?: (line: string) => void
  /** Structured diagnostic logger. Without one, Baileys' own logging stays silent. */
  logger?: Logger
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
  private readonly tlog: Logger
  private readonly logger: ReturnType<typeof pino>
  private connectedAt: number | null = null
  private lastCloseAt: number | null = null
  private lastCloseReason: string | null = null
  private lastUpsertAt: number | null = null
  private lastLiveUpsertAt: number | null = null
  private lastActivityAt: number | null = null
  private upserts = 0

  constructor(private readonly options: BaileysTransportOptions) {
    this.tlog = options.logger ? options.logger.child('transport') : nullLogger
    this.logger = options.logger
      ? pinoIntoLogger(this.tlog, process.env.WHATSAPP_CHANNEL_LOG_LEVEL ?? (options.logger.level === 'debug' ? 'info' : 'warn'))
      : pino({ level: process.env.WHATSAPP_CHANNEL_LOG_LEVEL ?? 'silent' })
  }

  /** Small state summary for the daemon heartbeat. */
  snapshot(): Record<string, unknown> {
    const ago = (at: number | null) => (at === null ? null : Math.round((Date.now() - at) / 1000))
    return {
      state: this.current.state,
      attempt: this.attempt,
      connectedForSec: this.current.state === 'open' ? ago(this.connectedAt) : null,
      lastCloseAgoSec: ago(this.lastCloseAt),
      lastCloseReason: this.lastCloseReason,
      lastActivityAgoSec: ago(this.lastActivityAt),
      lastUpsertAgoSec: ago(this.lastUpsertAt),
      lastLiveUpsertAgoSec: ago(this.lastLiveUpsertAt),
      upserts: this.upserts,
      wsReadyState: (this.sock as unknown as { ws?: { readyState?: number } } | null)?.ws?.readyState ?? null,
    }
  }

  async start(): Promise<void> {
    this.running = true
    while (this.running) {
      const reason = await this.connectOnce()
      if (!this.running || reason === 'stopped') break
      if (reason === 'logged_out') {
        this.tlog.error('logged_out', { note: 'WhatsApp logged this device out; run whatsapp-channel login again' })
        this.log('WhatsApp logged this device out. Run `whatsapp-channel login` again.')
        break
      }
      const wait = Math.min(60_000, 1000 * 2 ** this.attempt)
      this.attempt += 1
      this.log(`connection closed (${reason}); reconnecting in ${wait}ms`)
      this.tlog.warn('reconnect_scheduled', { reason, attempt: this.attempt, waitMs: wait, lastCloseReason: this.lastCloseReason })
      this.publish({ state: 'close', detail: reason, selfIds: this.current.selfIds })
      await sleep(wait)
    }
  }

  async stop(): Promise<void> {
    this.tlog.info('transport_stop')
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
    this.tlog.info('connect_attempt', { attempt: this.attempt, registered: Boolean(state.creds.registered) })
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
    this.watchSocket(sock)

    sock.ev.on('creds.update', (update) => {
      this.lastActivityAt = Date.now()
      this.tlog.debug('creds_update', { fields: Object.keys(update ?? {}) })
      return saveCreds()
    })
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      const kind: IngestKind = type === 'notify' ? 'live' : 'history'
      const now = Date.now()
      this.lastUpsertAt = now
      this.lastActivityAt = now
      if (type === 'notify') this.lastLiveUpsertAt = now
      this.upserts += 1
      this.tlog.info('messages_upsert', {
        type,
        kind,
        count: messages.length,
        note:
          type === 'append'
            ? 'append: recent incoming messages are pushed as live (see offline_push_decision); the rest are stored only'
            : kind === 'history'
              ? 'type is not notify, so the daemon stores these but does NOT push them as events'
              : undefined,
      })
      let offlinePushed = 0
      for (const message of messages) {
        if (type !== 'append') {
          this.consume(message, kind, `upsert:${type}`)
          continue
        }
        // Messages WhatsApp queued while this device was offline (a sleeping Mac, a dropped
        // connection) arrive as type "append". Recent incoming ones are real unread messages:
        // push them like live ones. Duplicates are impossible because pending rows are unique.
        const decision = offlineDecision(message, offlinePushMaxAgeMs())
        const level = extractSafely(message) ? 'info' : 'debug'
        this.tlog[level]('offline_push_decision', {
          source: 'upsert:append',
          id: message.key?.id,
          chat: message.key?.remoteJid,
          ageSec: decision.ageSec,
          fromMe: Boolean(message.key?.fromMe),
          decision: decision.push ? 'push_as_live' : 'keep_history',
          reason: decision.reason,
        })
        if (decision.push) offlinePushed += 1
        this.consume(message, decision.push ? 'live' : 'history', decision.push ? 'upsert:append(offline->live)' : `upsert:${type}`)
      }
      if (type === 'append') {
        this.tlog.info('offline_push_summary', { batch: messages.length, pushedAsLive: offlinePushed, keptHistory: messages.length - offlinePushed })
      }
    })
    sock.ev.on('messaging-history.set', ({ messages, chats, contacts, syncType, isLatest }) => {
      this.lastActivityAt = Date.now()
      this.tlog.info('history_set', { messages: messages?.length ?? 0, chats: chats?.length ?? 0, contacts: contacts?.length ?? 0, syncType, isLatest })
      for (const chat of chats ?? []) this.noteConversation(chat)
      for (const contact of contacts ?? []) this.noteContact(contact)
      for (const message of messages ?? []) this.consume(message, 'history', 'history_set')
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
        this.lastActivityAt = Date.now()
        this.tlog.info('connection_update', describeConnectionUpdate(update))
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
          this.connectedAt = Date.now()
          const selfIds = collectSelfIds(sock)
          this.publish({ state: 'open', selfIds, detail: 'connected' })
          this.log(`connected as ${selfIds.join(', ') || 'unknown'}`)
          void this.refreshGroups()
        }
        if (update.connection === 'close') {
          const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
          const loggedOut = code === DisconnectReason.loggedOut
          this.lastCloseAt = Date.now()
          this.lastCloseReason = `${code ?? 'no-code'} ${disconnectName(code)}`
          this.tlog.warn('connection_closed', {
            statusCode: code ?? null,
            reason: disconnectName(code),
            loggedOut,
            connectedForSec: this.connectedAt ? Math.round((Date.now() - this.connectedAt) / 1000) : null,
            ...describeDisconnect(update.lastDisconnect),
          })
          resolve(loggedOut ? 'logged_out' : 'reconnect')
        }
      })
    })
  }

  private watchSocket(sock: WASocket): void {
    const ws = (sock as unknown as { ws?: { on?: (event: string, cb: (...args: unknown[]) => void) => void } }).ws
    try {
      ws?.on?.('close', (code: unknown, reason: unknown) => {
        this.tlog.warn('ws_close', { code, reason: Buffer.isBuffer(reason) ? reason.toString('utf8').slice(0, 120) : reason })
      })
      ws?.on?.('error', (error: unknown) => {
        this.tlog.warn('ws_error', { error })
      })
    } catch {
      // diagnostics only
    }
  }

  private consume(message: WAMessage, kind: IngestKind, source = 'unknown'): void {
    if (message.key?.id) {
      this.recent.set(message.key.id, message)
      if (this.recent.size > 200) {
        const oldest = this.recent.keys().next().value
        if (oldest) this.recent.delete(oldest)
      }
    }
    let parsed: InboundMessage | null = null
    try {
      parsed = extractBaileysMessage(message)
    } catch (error) {
      this.tlog.error('msg_extract_failed', { source, ...describeMessage(message), error })
      throw error
    }
    const info = describeMessage(message)
    if (!parsed) {
      const reason = dropReason(message)
      const loud = reason.startsWith('decrypt_failed') || reason.startsWith('unsupported_content')
      const fields = { source, kind, reason, ...info }
      if (loud) this.tlog.warn('msg_dropped', fields)
      else this.tlog.debug('msg_dropped', fields)
      return
    }
    this.tlog.info('msg_in', {
      source,
      kind,
      ...info,
      parsed: true,
      bodyLen: parsed.body.length,
      hasText: parsed.body.length > 0 && !(parsed.hasMedia && parsed.body === `[${parsed.mediaKind}]`),
      mediaKind: parsed.mediaKind,
      mediaMime: parsed.mediaMime,
      mentions: parsed.mentionedJids.length,
      senderPn: parsed.senderPn,
      preview: this.tlog.level === 'debug' ? parsed.body.replace(/\s+/g, ' ').slice(0, 40) : undefined,
    })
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

const DISCONNECT_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(DisconnectReason)
    .filter(([, value]) => typeof value === 'number')
    .map(([name, value]) => [value as number, name]),
)

function disconnectName(code: number | undefined): string {
  return code === undefined ? 'unknown' : (DISCONNECT_NAMES[code] ?? 'other')
}

function describeDisconnect(last: unknown): Record<string, unknown> {
  const error = (last as { error?: Error & { output?: { statusCode?: number; payload?: unknown }; data?: unknown } } | undefined)?.error
  if (!error) return { lastDisconnect: null }
  return {
    errorName: error.name,
    errorMessage: String(error.message ?? '').slice(0, 200),
    errorCode: (error as { code?: unknown }).code,
    payload: error.output?.payload,
    date: (last as { date?: Date } | undefined)?.date?.toISOString?.(),
  }
}

function describeConnectionUpdate(update: Record<string, unknown>): Record<string, unknown> {
  return {
    connection: update.connection ?? null,
    hasQr: Boolean(update.qr),
    isNewLogin: update.isNewLogin,
    isOnline: update.isOnline,
    receivedPendingNotifications: update.receivedPendingNotifications,
    ...(update.lastDisconnect ? describeDisconnect(update.lastDisconnect) : {}),
  }
}

/** Facts about a raw Baileys message for the log. Never includes media keys or full bodies. */
export function describeMessage(message: WAMessage): Record<string, unknown> {
  const key = message.key ?? {}
  const timestamp = toMillis(message.messageTimestamp)
  let unwrapped: string[] = []
  try {
    unwrapped = Object.keys((extractMessageContent(message.message) as Record<string, unknown> | undefined) ?? {})
  } catch {
    unwrapped = ['(extract failed)']
  }
  const stub = message.messageStubType
  const stubName = typeof stub === 'number' ? (proto.WebMessageInfo.StubType[stub] ?? String(stub)) : undefined
  const params = Array.isArray(message.messageStubParameters) ? message.messageStubParameters.map((item) => String(item).slice(0, 80)).slice(0, 3) : undefined
  return {
    id: key.id,
    chat: key.remoteJid,
    chatAlt: (key as { remoteJidAlt?: string }).remoteJidAlt,
    participant: key.participant,
    participantAlt: (key as { participantAlt?: string }).participantAlt,
    fromMe: Boolean(key.fromMe),
    addressingMode: (key as { addressingMode?: string }).addressingMode,
    ts: new Date(timestamp).toISOString(),
    ageSec: Math.round((Date.now() - timestamp) / 1000),
    contentKeys: Object.keys(message.message ?? {}),
    unwrappedKeys: unwrapped,
    stub: stubName,
    stubParams: params,
    pushName: message.pushName ? '(set)' : undefined,
  }
}

/** Why a raw message produced no inbound message, in one short code. */
export function dropReason(message: WAMessage): string {
  const key = message.key ?? {}
  if (!key.remoteJid || !key.id) return 'no_key'
  if (isIgnoredChat(key.remoteJid)) return 'ignored_chat'
  const stub = message.messageStubType
  const stubName = typeof stub === 'number' ? (proto.WebMessageInfo.StubType[stub] ?? String(stub)) : ''
  const content = extractMessageContent(message.message) as Record<string, unknown> | undefined
  const keys = Object.keys(content ?? {})
  if (!content || keys.length === 0) {
    if (stubName === 'CIPHERTEXT') return `decrypt_failed (${(message.messageStubParameters ?? []).map((item: unknown) => String(item).slice(0, 80)).join(' | ') || 'no detail'})`
    if (stubName) return `stub_${stubName}`
    return 'empty_message'
  }
  const quiet = new Set(['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'reactionMessage', 'pollUpdateMessage', 'encReactionMessage'])
  if (keys.every((item) => quiet.has(item))) return `protocol_only (${keys.join(',')})`
  return `unsupported_content (${keys.join(',')})`
}

/** pino logger whose output goes to the structured log (Baileys' decrypt errors and warnings land here). */
function pinoIntoLogger(target: Logger, level: string): ReturnType<typeof pino> {
  const stream = {
    write(chunk: string): void {
      try {
        const parsed = JSON.parse(chunk) as Record<string, unknown>
        const { level: numeric, time: _time, pid: _pid, hostname: _hostname, msg, ...rest } = parsed
        const n = typeof numeric === 'number' ? numeric : 30
        const fields = { msg: typeof msg === 'string' ? msg.slice(0, 300) : undefined, ...(redact(rest) as Record<string, unknown>) }
        if (n >= 50) target.error('baileys_log', fields)
        else if (n >= 40) target.warn('baileys_log', fields)
        else if (n >= 30) target.info('baileys_log', fields)
        else target.debug('baileys_log', fields)
      } catch {
        // ignore malformed pino output
      }
    },
  }
  return pino({ level }, stream as unknown as NodeJS.WritableStream)
}

/** How old a queued-while-offline message may be and still be pushed as an event. */
function offlinePushMaxAgeMs(): number {
  const hours = Number(process.env.WHATSAPP_CHANNEL_OFFLINE_PUSH_HOURS ?? 12)
  return (Number.isFinite(hours) && hours >= 0 ? hours : 12) * 60 * 60 * 1000
}

export type OfflineDecision = { push: boolean; reason: string; ageSec: number }

/**
 * Should a message that arrived as upsert type "append" be pushed like a live one?
 * Only real incoming chat messages: not our own, not a stub (calls, system notices), and recent.
 */
export function offlineDecision(message: WAMessage, maxAgeMs: number): OfflineDecision {
  const ageSec = Math.round((Date.now() - toMillis(message.messageTimestamp)) / 1000)
  if (message.key?.fromMe) return { push: false, reason: 'from_me', ageSec }
  const stub = message.messageStubType
  const hasContent = Object.keys(message.message ?? {}).length > 0
  if ((typeof stub === 'number' && stub !== 0) || !hasContent) return { push: false, reason: 'stub_or_no_content', ageSec }
  if (ageSec * 1000 > maxAgeMs) return { push: false, reason: 'too_old', ageSec }
  return { push: true, reason: 'recent_incoming', ageSec }
}

export function isRecentIncoming(message: WAMessage, maxAgeMs: number): boolean {
  return offlineDecision(message, maxAgeMs).push
}

function extractSafely(message: WAMessage): boolean {
  try {
    return extractBaileysMessage(message) !== null
  } catch {
    return false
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