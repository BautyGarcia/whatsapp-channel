import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { presentChats } from './chat-directory.js'
import { baseName, startClockWatch } from './diagnostics.js'
import { nullLogger, type Logger } from './log.js'
import { loadDesktopNames } from './desktop-names.js'
import { emptyConfig, loadConfig, parseConfig, type ProjectConfig } from './config.js'
import { readEntries, type LogFilter } from './logs-view.js'
import { pickDelay, sleep } from './delay.js'
import { senderAllowed } from './jid.js'
import { LidIndex, readSelfProfile, type SelfProfile } from './lid-map.js'
import {
  authDir,
  daemonSocketPath,
  dbPath,
  ensureHome,
  ensureToken,
  linksPath,
  projectConfigCacheDir,
  projectConfigCachePath,
  projectId,
  readProjectRegistry,
  rememberProject,
  tokensMatch,
} from './paths.js'
import { findLink, routeMessage } from './routing.js'
import { MessageStore } from './store.js'
import type { WhatsAppTransport } from './transport.js'
import type { ChatRecord, InboundMessage, QuoteTarget, StoredMessage, TransportStatus } from './types.js'

type ProjectView = { id: string; cwd: string; config: ProjectConfig }

type SocketState = {
  authed: boolean
  projectId?: string
  cwd?: string
  clientPid?: number
  connectedAt: number
  requests: number
}

type Subscriber = {
  socket: net.Socket
  projectId: string
  cwd: string
  clientPid?: number
  since: number
  send: (value: unknown) => void
}

export type DaemonOptions = {
  home: string
  transport: WhatsAppTransport
  now?: () => number
  delay?: (ms: number) => Promise<void>
  random?: () => number
  log?: (line: string) => void
  /** Structured diagnostic logger (see log.ts). */
  logger?: Logger
}

export class Daemon {
  private readonly now: () => number
  private readonly delay: (ms: number) => Promise<void>
  private readonly random: () => number
  private readonly log: (line: string) => void
  private readonly dlog: Logger
  private clockWatch: { stop: () => void } | null = null
  private lastInboundAt: number | null = null
  private lastLiveInboundAt: number | null = null
  private lastPushAt: number | null = null
  private store: MessageStore | null = null
  private server: net.Server | null = null
  private readonly sockets = new Map<net.Socket, SocketState>()
  private readonly subscribers: Subscriber[] = []
  private transportStatus: TransportStatus = { state: 'close', selfIds: [] }
  private readonly startedAt = Date.now()
  private transportDone: Promise<void> | null = null
  private readonly lidIndex: LidIndex

  constructor(private readonly options: DaemonOptions) {
    this.now = options.now ?? Date.now
    this.delay = options.delay ?? sleep
    this.random = options.random ?? Math.random
    this.log = options.log ?? (() => {})
    this.dlog = options.logger ?? nullLogger
    this.lidIndex = new LidIndex(authDir(options.home))
  }

  private sameChat = (left: string, right: string): boolean => {
    this.lidIndex.reloadIfStale()
    return this.lidIndex.sameChat(left, right)
  }

  private selfProfile(): SelfProfile {
    return readSelfProfile(authDir(this.options.home))
  }

  async start(): Promise<void> {
    ensureHome(this.options.home)
    ensureToken(this.options.home)
    this.store = new MessageStore(dbPath(this.options.home))
    for (const project of readProjectRegistry(this.options.home)) {
      this.store.registerProject(project.id, project.cwd, this.now())
    }
    this.options.transport.onMessage((message, kind) => {
      try {
        this.handleInbound(message, kind)
      } catch (error) {
        this.log(`inbound failed: ${error instanceof Error ? error.message : String(error)}`)
        this.dlog.error('inbound_failed', { id: message.id, chat: message.chatJid, kind, error })
      }
    })
    this.options.transport.onChat((chat) => {
      try {
        this.store?.upsertChat(chat)
      } catch (error) {
        this.log(`chat update failed: ${error instanceof Error ? error.message : String(error)}`)
        this.dlog.warn('chat_update_failed', { chat: chat.jid, error })
      }
    })
    this.options.transport.onStatus((status) => {
      this.transportStatus = status
      this.log(`transport ${status.state}${status.detail ? ` (${status.detail})` : ''}`)
      this.dlog.info('transport_status', { state: status.state, detail: status.detail, selfIds: status.selfIds.length, subscribers: this.subscribers.length })
    })
    await this.listen()
    this.transportDone = this.options.transport.start()
    this.log(`listening on ${daemonSocketPath(this.options.home)}`)
    this.dlog.info('daemon_listening', { sock: daemonSocketPath(this.options.home), transport: this.options.transport.mode })
    this.clockWatch = startClockWatch(this.dlog, { snapshot: () => this.heartbeatSnapshot() })
  }

  async close(reason = 'close'): Promise<void> {
    this.dlog.warn('daemon_close', { reason, sockets: this.sockets.size, subscribers: this.subscribers.length })
    this.clockWatch?.stop()
    this.clockWatch = null
    for (const socket of this.sockets.keys()) socket.destroy()
    this.sockets.clear()
    this.subscribers.splice(0, this.subscribers.length)
    await this.options.transport.stop()
    await this.transportDone?.catch(() => {})
    if (this.server) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()))
      this.server = null
    }
    const sock = daemonSocketPath(this.options.home)
    if (process.platform !== 'win32' && fs.existsSync(sock)) {
      try {
        fs.unlinkSync(sock)
      } catch {
        // another process may already have removed it
      }
    }
    this.store?.close()
    this.store = null
  }

  private heartbeatSnapshot(): Record<string, unknown> {
    const ago = (at: number | null) => (at === null ? null : Math.round((this.now() - at) / 1000))
    let pending: { project: string; pending: number }[] = []
    try {
      pending = (this.store?.listProjects() ?? []).map((project) => ({
        project: baseName(project.cwd),
        pending: this.store?.countPending(project.id) ?? 0,
      }))
    } catch {
      // diagnostics only
    }
    const transport = this.options.transport as { snapshot?: () => Record<string, unknown> }
    return {
      connection: this.options.transport.status().state,
      transport: transport.snapshot?.(),
      subscribers: this.subscribers.map((sub) => ({ project: baseName(sub.cwd), pid: sub.clientPid ?? null, forSec: Math.round((this.now() - sub.since) / 1000) })),
      sockets: this.sockets.size,
      pending: pending.filter((item) => item.pending > 0),
      lastInboundAgoSec: ago(this.lastInboundAt),
      lastLiveInboundAgoSec: ago(this.lastLiveInboundAt),
      lastPushAgoSec: ago(this.lastPushAt),
    }
  }

  private async listen(): Promise<void> {
    const sock = daemonSocketPath(this.options.home)
    if (process.platform !== 'win32' && fs.existsSync(sock)) fs.unlinkSync(sock)
    const server = net.createServer((socket) => this.onSocket(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error)
      server.once('error', onError)
      server.listen(sock, () => {
        server.off('error', onError)
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(sock, 0o600)
          } catch {
            // ignore
          }
        }
        resolve()
      })
    })
  }

  private onSocket(socket: net.Socket): void {
    const state: SocketState = { authed: false, connectedAt: Date.now(), requests: 0 }
    this.sockets.set(socket, state)
    this.dlog.debug('socket_open', { sockets: this.sockets.size })
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > 4_000_000) {
        socket.destroy()
        return
      }
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim()) this.onLine(socket, state, line)
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('close', (hadError: boolean) => {
      this.sockets.delete(socket)
      let removed = 0
      for (let i = this.subscribers.length - 1; i >= 0; i -= 1) {
        if (this.subscribers[i]?.socket === socket) {
          this.subscribers.splice(i, 1)
          removed += 1
        }
      }
      const fields = {
        project: state.cwd ? baseName(state.cwd) : null,
        clientPid: state.clientPid ?? null,
        hadError,
        wasSubscriber: removed > 0,
        connectedForSec: Math.round((Date.now() - state.connectedAt) / 1000),
        requests: state.requests,
        subscribersLeft: this.subscribers.length,
      }
      if (removed > 0) this.dlog.warn('unsubscribed', { ...fields, note: 'session socket closed; events for this project stay pending until a session subscribes again' })
      else this.dlog.debug('socket_closed', fields)
    })
    socket.on('error', (error) => {
      this.dlog.warn('socket_error', { project: state.cwd ? baseName(state.cwd) : null, clientPid: state.clientPid ?? null, error })
      socket.destroy()
    })
  }

  private onLine(socket: net.Socket, state: SocketState, line: string): void {
    let parsed: { id?: unknown; method?: unknown; params?: unknown }
    try {
      parsed = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown }
    } catch {
      this.send(socket, { id: null, ok: false, error: 'Invalid JSON.' })
      return
    }
    const id = typeof parsed.id === 'string' ? parsed.id : null
    const method = typeof parsed.method === 'string' ? parsed.method : ''
    const params = parsed.params && typeof parsed.params === 'object' ? (parsed.params as Record<string, unknown>) : {}
    const started = Date.now()
    state.requests += 1
    void this.dispatch(socket, state, id, method, params)
      .then((result) => {
        this.dlog.debug('request', { method, ms: Date.now() - started, project: state.cwd ? baseName(state.cwd) : null, clientPid: state.clientPid ?? null })
        if (method === 'shutdown') {
          this.dlog.warn('shutdown_requested', { clientPid: state.clientPid ?? null })
          this.send(socket, { id, ok: true, result })
          setTimeout(() => {
            void this.close('shutdown_rpc')
          }, 30)
          return
        }
        this.send(socket, { id, ok: true, result })
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.dlog.warn('request_failed', { method, ms: Date.now() - started, project: state.cwd ? baseName(state.cwd) : null, clientPid: state.clientPid ?? null, error: message })
        this.send(socket, { id, ok: false, error: message })
      })
  }

  private async dispatch(
    socket: net.Socket,
    state: SocketState,
    id: string | null,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (!id) throw new Error('Every request needs a string id.')
    if (method === 'hello') {
      const token = typeof params.token === 'string' ? params.token : ''
      if (!tokensMatch(token, ensureToken(this.options.home))) throw new Error('Bad daemon token.')
      state.authed = true
      if (typeof params.clientPid === 'number') state.clientPid = params.clientPid
      this.dlog.debug('hello', { clientPid: state.clientPid ?? null })
      return { protocol: 1 }
    }
    if (!state.authed) throw new Error('Send hello before any other request.')
    if (typeof params.cwd === 'string' && params.cwd.trim() && 'links' in params) {
      this.syncProjectConfig(params.cwd, params.links)
    }
    switch (method) {
      case 'ping':
        return { pong: true, now: this.now(), connection: this.options.transport.status().state }
      case 'logs_tail':
        return this.logsTail(params)
      case 'read_media':
        return this.readMedia(
          requireString(params, 'cwd'),
          requireString(params, 'chatJid'),
          requireString(params, 'messageId'),
          optionalNumber(params, 'offset') ?? 0,
          optionalNumber(params, 'length') ?? 512 * 1024,
        )
      case 'status':
        return this.statusPayload()
      case 'register_project':
        return this.register(requireString(params, 'cwd'))
      case 'subscribe':
        return this.subscribe(socket, state, requireString(params, 'cwd'), optionalString(params, 'sessionId'))
      case 'ack':
        return this.ack(state, params.ids)
      case 'reply':
        return this.reply(requireString(params, 'cwd'), requireString(params, 'chatJid'), requireString(params, 'text'), optionalString(params, 'quoteId'))
      case 'react':
        return this.react(
          requireString(params, 'cwd'),
          requireString(params, 'chatJid'),
          requireString(params, 'messageId'),
          requireString(params, 'emoji'),
        )
      case 'fetch_messages':
        return this.fetchMessages(
          requireString(params, 'cwd'),
          requireString(params, 'chatJid'),
          optionalNumber(params, 'limit') ?? 30,
          optionalNumber(params, 'before'),
        )
      case 'list_linked_chats':
        return this.listLinked(requireString(params, 'cwd'))
      case 'list_recent_chats':
        return this.listRecent(optionalNumber(params, 'limit') ?? 40, optionalString(params, 'query'))
      case 'download':
        return this.download(requireString(params, 'cwd'), requireString(params, 'chatJid'), requireString(params, 'messageId'))
      case 'backlog_summary':
        return this.backlogSummary(requireString(params, 'cwd'))
      case 'flush':
        return this.flush(requireString(params, 'cwd'), optionalNumber(params, 'hours') ?? 12)
      case 'ingest':
        return this.ingest(params.message, optionalString(params, 'kind'))
      case 'shutdown':
        return { stopping: true }
      default:
        throw new Error(`Unknown method ${method}.`)
    }
  }

  private statusPayload(): unknown {
    const projects = this.projects().map((project) => ({
      id: project.id,
      cwd: project.cwd,
      links: project.config.links.length,
      pending: this.store?.countPending(project.id) ?? 0,
      reply: project.config.reply,
    }))
    return {
      transport: this.options.transport.mode,
      connection: this.options.transport.status(),
      subscribers: this.subscribers.length,
      projects,
      uptimeMs: this.now() - this.startedAt,
    }
  }

  private register(cwd: string): { id: string; cwd: string } {
    const project = rememberProject(this.options.home, cwd)
    this.store?.registerProject(project.id, project.cwd, this.now())
    return project
  }

  private subscribe(socket: net.Socket, state: SocketState, cwd: string, _sessionId: string | undefined): unknown {
    const project = this.register(cwd)
    state.projectId = project.id
    state.cwd = project.cwd
    const existing = this.subscribers.find((sub) => sub.socket === socket)
    if (existing) {
      existing.projectId = project.id
      existing.cwd = project.cwd
    } else {
      this.subscribers.push({
        socket,
        projectId: project.id,
        cwd: project.cwd,
        clientPid: state.clientPid,
        since: this.now(),
        send: (value) => this.send(socket, value),
      })
    }
    const backlogConfig = this.safeProjectConfig(project.cwd)
    const backlog = (this.store?.pendingForProject(project.id, 200) ?? []).map((message) => {
      const link = findLink(backlogConfig, message.chatJid, this.sameChat, message.isGroup ? null : message.senderPn)
      return link ? { ...message, linkChat: link.chat } : message
    })
    this.dlog.info('subscribed', {
      project: baseName(project.cwd),
      cwd: project.cwd,
      projectId: project.id,
      clientPid: state.clientPid ?? null,
      alreadySubscribed: Boolean(existing),
      backlog: backlog.length,
      backlogIds: backlog.slice(0, 10).map((message) => message.id),
      subscribersNow: this.subscribers.length,
      connection: this.options.transport.status().state,
    })
    return { projectId: project.id, cwd: project.cwd, backlog }
  }

  private ack(state: SocketState, ids: unknown): { updated: number } {
    if (!state.projectId) throw new Error('Subscribe before acknowledging messages.')
    if (!Array.isArray(ids)) throw new Error('ids must be an array.')
    const items = ids.map((item) => {
      if (!item || typeof item !== 'object') throw new Error('Each id must be an object.')
      const record = item as { id?: unknown; chatJid?: unknown }
      if (typeof record.id !== 'string' || typeof record.chatJid !== 'string') {
        throw new Error('Each id needs id and chatJid strings.')
      }
      return { id: record.id, chatJid: record.chatJid }
    })
    const updated = this.store?.markDelivered(state.projectId, items, this.now()) ?? 0
    this.dlog.info('ack', { project: state.cwd ? baseName(state.cwd) : state.projectId, ids: items.map((item) => item.id), updated })
    return { updated }
  }

  private async reply(cwd: string, chatJid: string, text: string, quoteId: string | undefined): Promise<unknown> {
    const { config } = this.requireProject(cwd)
    const link = findLink(config, chatJid, this.sameChat)
    if (!link) {
      throw new Error(`Refusing to message ${chatJid}: that chat is not linked to this project.`)
    }
    if (text.length > 4096) throw new Error('Reply is longer than 4096 characters. Split it.')
    this.requireOpen()
    const quote = quoteId ? this.quoteFor(chatJid, quoteId) : undefined
    const ms = pickDelay(config.sendDelayMs, this.random)
    await this.options.transport.typing(chatJid, true)
    try {
      await this.delay(ms)
      const sent = await this.options.transport.sendText(chatJid, text, quote)
      const outbound: InboundMessage = {
        id: sent.id,
        chatJid,
        senderJid: this.options.transport.selfIds()[0] ?? 'me',
        senderPn: null,
        senderName: null,
        body: text,
        timestamp: this.now(),
        fromMe: true,
        isGroup: chatJid.endsWith('@g.us'),
        mentionedJids: [],
        hasMedia: false,
        mediaKind: null,
        mediaMime: null,
        quoteId: quoteId ?? null,
        rawKey: { remoteJid: chatJid, id: sent.id, fromMe: true },
        rawMessage: null,
      }
      this.store?.upsertMessage(outbound, this.options.transport.mode === 'mock' ? 'mock' : 'live')
      this.dlog.info('reply_sent', { project: baseName(cwd), chat: chatJid, id: sent.id, textLen: text.length, delayedMs: ms, quote: quoteId ?? null })
      return { id: sent.id, chatJid, label: link.label, delayedMs: ms, reply: config.reply }
    } finally {
      await this.options.transport.typing(chatJid, false).catch(() => {})
    }
  }

  private async react(cwd: string, chatJid: string, messageId: string, emoji: string): Promise<unknown> {
    const { config } = this.requireProject(cwd)
    const link = findLink(config, chatJid, this.sameChat)
    if (!link) throw new Error(`Refusing to react in ${chatJid}: that chat is not linked to this project.`)
    if ([...emoji].length > 8) throw new Error('Reaction must be a short emoji.')
    this.requireOpen()
    const quote = this.quoteFor(chatJid, messageId)
    const ms = pickDelay(config.sendDelayMs, this.random)
    await this.delay(Math.min(ms, 800))
    await this.options.transport.react(chatJid, emoji, quote)
    return { reacted: emoji || '(removed)', messageId, chatJid, label: link.label }
  }

  private fetchMessages(cwd: string, chatJid: string, limit: number, before: number | undefined): unknown {
    const { config } = this.requireProject(cwd)
    const link = findLink(config, chatJid, this.sameChat)
    if (!link) throw new Error(`Refusing to read ${chatJid}: that chat is not linked to this project.`)
    const bounded = Math.min(Math.max(limit, 1), 200)
    const collected: StoredMessage[] = []
    const seen = new Set<string>()
    for (const jid of this.aliasJids(chatJid)) {
      for (const message of this.store?.fetchMessages(jid, bounded, before) ?? []) {
        const key = `${message.chatJid}/${message.id}`
        if (seen.has(key)) continue
        seen.add(key)
        collected.push(message)
      }
    }
    collected.sort((a, b) => a.timestamp - b.timestamp)
    const messages = collected.slice(-bounded).filter((message) =>
      message.fromMe || senderAllowed(link.allow, message.senderJid, message.senderPn),
    )
    this.dlog.info('fetch_result', {
      project: baseName(cwd),
      chat: chatJid,
      aliases: this.aliasJids(chatJid),
      asked: bounded,
      collected: collected.length,
      returned: messages.length,
      filteredBySenderAllow: collected.slice(-bounded).length - messages.length,
      newestFirst: messages
        .slice(-10)
        .reverse()
        .map((message) => ({
          id: message.id,
          t: new Date(message.timestamp).toISOString(),
          fromMe: message.fromMe,
          ingest: message.ingest,
          mediaKind: message.mediaKind,
          hasMedia: message.hasMedia,
          bodyLen: message.body.length,
          bodyIsPlaceholder: message.hasMedia && message.body === `[${message.mediaKind}]`,
        })),
    })
    return {
      chatJid,
      label: link.label,
      messages: messages.map(publicMessage),
    }
  }

  private listLinked(cwd: string): unknown {
    const { config } = this.requireProject(cwd)
    return {
      reply: config.reply,
      sendDelayMs: config.sendDelayMs,
      chats: config.links.map((link) => ({
        chat: link.chat,
        label: link.label,
        mode: link.mode,
        allow: link.allow,
        reply: link.reply ?? config.reply,
        replySource: link.reply ? 'chat' : 'project',
        policy: link.policy ?? null,
      })),
    }
  }

  private async listRecent(limit: number, query?: string): Promise<ChatRecord[]> {
    let groups: ChatRecord[] = []
    if (this.options.transport.status().state === 'open') {
      try {
        groups = await this.options.transport.listGroups()
        for (const group of groups) this.store?.upsertChat(group)
      } catch (error) {
        this.log(`list groups failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const stored = this.store?.listChats(5_000) ?? []
    const seen = new Set(stored.map((chat) => chat.jid))
    const combined = [...stored, ...groups.filter((group) => !seen.has(group.jid))]
    const presented = presentChats(combined, this.lidIndex, this.selfProfile(), limit, query, loadDesktopNames())
    return this.applyLinkedLabels(presented)
  }

  private applyLinkedLabels(chats: ChatRecord[]): ChatRecord[] {
    const labels: { chat: string; label: string }[] = []
    for (const project of readProjectRegistry(this.options.home)) {
      try {
        for (const link of this.projectConfig(project.cwd).links) {
          if (link.label.trim()) labels.push({ chat: link.chat, label: link.label.trim() })
        }
      } catch {
        // A broken links file should not hide the chat list.
      }
    }
    if (labels.length === 0) return chats
    return chats.map((chat) => {
      if (chat.name?.trim()) return chat
      const hit = labels.find((link) => this.sameChat(link.chat, chat.jid))
      if (!hit) return chat
      return { ...chat, name: hit.label }
    })
  }

  private directoryName(message: InboundMessage): string | null {
    if (message.isGroup || message.fromMe) return null
    return message.senderName
  }

  private storedMessage(chatJid: string, messageId: string): StoredMessage | null {
    for (const jid of this.aliasJids(chatJid)) {
      const stored = this.store?.getMessage(jid, messageId)
      if (stored) return stored
    }
    return null
  }

  private aliasJids(chatJid: string): string[] {
    this.lidIndex.reloadIfStale()
    return this.lidIndex.aliases(chatJid)
  }

  private async download(cwd: string, chatJid: string, messageId: string): Promise<unknown> {
    const { config } = this.requireProject(cwd)
    const link = findLink(config, chatJid, this.sameChat)
    if (!link) throw new Error(`Refusing to download from ${chatJid}: that chat is not linked to this project.`)
    const stored = this.storedMessage(chatJid, messageId)
    if (!stored) throw new Error(`No stored message ${messageId} in ${chatJid}.`)
    if (!stored.fromMe && !senderAllowed(link.allow, stored.senderJid, stored.senderPn)) {
      throw new Error('That sender is not on the allow list for this chat.')
    }
    if (stored.mediaPath && fs.existsSync(stored.mediaPath)) {
      const bytes = fs.statSync(stored.mediaPath).size
      return { path: stored.mediaPath, mime: stored.mediaMime ?? 'application/octet-stream', bytes }
    }
    const raw = this.store?.getRawMessage(stored.chatJid, messageId) ?? null
    const inbound: InboundMessage = {
      id: stored.id,
      chatJid: stored.chatJid,
      senderJid: stored.senderJid,
      senderPn: stored.senderPn,
      senderName: stored.senderName,
      body: stored.body,
      timestamp: stored.timestamp,
      fromMe: stored.fromMe,
      isGroup: stored.isGroup,
      mentionedJids: stored.mentionedJids,
      hasMedia: stored.hasMedia,
      mediaKind: stored.mediaKind,
      mediaMime: stored.mediaMime,
      quoteId: stored.quoteId,
      rawKey: stored.rawKeyJson ? (JSON.parse(stored.rawKeyJson) as Record<string, unknown>) : null,
      rawMessage: raw,
    }
    this.dlog.info('download_start', { project: baseName(cwd), chat: chatJid, id: messageId, mediaKind: stored.mediaKind, mime: stored.mediaMime, hasRaw: raw !== null })
    const file = await this.options.transport.download(inbound)
    this.dlog.info('download_done', { id: messageId, bytes: file.bytes, mime: file.mime })
    this.store?.setMedia(stored.chatJid, messageId, file.path, file.mime)
    return file
  }

  private backlogSummary(cwd: string): unknown {
    const project = this.register(cwd)
    const config = this.safeProjectConfig(project.cwd)
    return {
      projectId: project.id,
      pending: this.store?.countPending(project.id) ?? 0,
      links: config.links.map((link) => ({
        chat: link.chat,
        label: link.label,
        mode: link.mode,
        reply: link.reply ?? config.reply,
        policy: link.policy ?? null,
        recent: this.recentForChat(link.chat, 6).map((message) => ({
          id: message.id,
          timestamp: message.timestamp,
          fromMe: message.fromMe,
          senderName: message.senderName,
          body: message.body.slice(0, 280),
        })),
      })),
      reply: config.reply,
      connection: this.options.transport.status().state,
    }
  }

  private recentForChat(chatJid: string, limit: number): StoredMessage[] {
    const collected: StoredMessage[] = []
    const seen = new Set<string>()
    for (const jid of this.aliasJids(chatJid)) {
      for (const message of this.store?.fetchMessages(jid, limit) ?? []) {
        const key = `${message.chatJid}/${message.id}`
        if (seen.has(key)) continue
        seen.add(key)
        collected.push(message)
      }
    }
    collected.sort((a, b) => a.timestamp - b.timestamp)
    return collected.slice(-limit)
  }

  private flush(cwd: string, hours: number): unknown {
    const project = this.requireProject(cwd)
    const since = this.now() - Math.min(Math.max(hours, 0), 24 * 14) * 60 * 60 * 1000
    const queued: StoredMessage[] = []
    for (const link of project.config.links) {
      const rows: StoredMessage[] = []
      const seen = new Set<string>()
      for (const jid of this.aliasJids(link.chat)) {
        for (const message of this.store?.messagesSince(jid, since) ?? []) {
          const key = `${message.chatJid}/${message.id}`
          if (seen.has(key)) continue
          seen.add(key)
          rows.push(message)
        }
      }
      for (const message of rows) {
        const decision = routeMessage(message, project.config, this.options.transport.selfIds(), this.sameChat)
        if (!decision.deliver) continue
        const inserted = this.store?.insertPending(project.id, message.id, message.chatJid, this.now())
        if (inserted) queued.push({ ...message, linkChat: decision.link?.chat })
      }
    }
    this.pushToProject(project.id, queued)
    return { queued: queued.length }
  }

  private ingest(message: unknown, kind: string | undefined): { stored: boolean; deliveredTo: string[] } {
    if (this.options.transport.mode !== 'mock') {
      throw new Error('ingest is only available when the daemon is running with the mock transport.')
    }
    const inbound = parseInbound(message)
    const ingestKind = kind === 'history' ? 'history' : 'live'
    if (this.options.transport.mode === 'mock') {
      const mock = this.options.transport as { inject?: (message: InboundMessage, kind: 'live' | 'history') => void }
      if (mock.inject) {
        mock.inject(inbound, ingestKind)
        return { stored: true, deliveredTo: this.deliveredProjectIds(inbound) }
      }
    }
    this.handleInbound(inbound, ingestKind)
    return { stored: true, deliveredTo: this.deliveredProjectIds(inbound) }
  }

  private handleInbound(message: InboundMessage, kind: 'live' | 'history'): void {
    const now = this.now()
    this.lastInboundAt = now
    if (kind === 'live') this.lastLiveInboundAt = now
    const base = {
      kind,
      id: message.id,
      chat: message.chatJid,
      senderJid: message.senderJid,
      senderPn: message.senderPn,
      fromMe: message.fromMe,
      isGroup: message.isGroup,
      mediaKind: message.mediaKind,
      bodyLen: message.body.length,
      ageSec: Math.round((now - message.timestamp) / 1000),
      connection: this.options.transport.status().state,
    }
    const preview = message.body.slice(0, 80)
    this.store?.upsertChat({
      jid: message.chatJid,
      name: this.directoryName(message),
      isGroup: message.isGroup,
      lastMessageAt: message.timestamp,
      preview: null,
    })
    const allProjects = this.projects()
    const projects = allProjects.filter((project) => findLink(project.config, message.chatJid, this.sameChat, message.isGroup ? null : message.senderPn))
    if (projects.length === 0) {
      this.dlog.debug('inbound_unlinked', {
        ...base,
        aliases: this.aliasJids(message.chatJid),
        linkedChats: [...new Set(allProjects.flatMap((project) => project.config.links.map((link) => link.chat)))],
        note: 'no project links this chat (or its phone/@lid alias); stored nowhere except the chat directory',
      })
      return
    }
    this.dlog.info('inbound', { ...base, projects: projects.map((project) => baseName(project.cwd)) })
    this.store?.upsertChat({
      jid: message.chatJid,
      name: this.directoryName(message),
      isGroup: message.isGroup,
      lastMessageAt: message.timestamp,
      preview,
    })
    this.store?.upsertMessage(message, kind === 'history' ? 'history' : this.options.transport.mode === 'mock' ? 'mock' : 'live')
    if (kind === 'history') {
      const wouldDeliver = projects.map((project) => {
        const decision = routeMessage(message, project.config, this.options.transport.selfIds(), this.sameChat)
        return { project: baseName(project.cwd), deliver: decision.deliver, reason: decision.reason }
      })
      this.dlog.warn('history_not_pushed', {
        ...base,
        wouldDeliver,
        subscribers: this.subscribers.length,
        note: 'ingested as history (Baileys upsert type was not notify, and it was not a recent incoming offline-queued message): stored, NOT pushed as a channel event',
      })
      return
    }
    const stored = this.store?.getMessage(message.chatJid, message.id)
    if (!stored) {
      this.dlog.error('stored_message_missing', base)
      return
    }
    for (const project of projects) {
      const decision = routeMessage(message, project.config, this.options.transport.selfIds(), this.sameChat)
      const label = baseName(project.cwd)
      this.dlog.info('route', {
        id: message.id,
        project: label,
        deliver: decision.deliver,
        reason: decision.reason,
        linkChat: decision.link?.chat,
        linkLabel: decision.link?.label,
        linkMode: decision.link?.mode,
        chat: message.chatJid,
        senderPn: message.senderPn,
        aliases: this.aliasJids(message.chatJid),
      })
      if (!decision.deliver) continue
      const inserted = this.store?.insertPending(project.id, message.id, message.chatJid, this.now())
      this.dlog.info('pending_insert', { id: message.id, project: label, inserted: Boolean(inserted) })
      if (!inserted) continue
      this.pushToProject(project.id, [{ ...stored, linkChat: decision.link?.chat }])
    }
  }

  private pushToProject(projectId: string, messages: StoredMessage[]): void {
    if (messages.length === 0) return
    const targets = this.subscribers.filter((sub) => sub.projectId === projectId)
    for (const sub of targets) {
      for (const message of messages) sub.send({ push: 'message', message })
    }
    this.lastPushAt = this.now()
    const fields = {
      projectId,
      ids: messages.map((message) => message.id),
      subscribersForProject: targets.map((sub) => ({ pid: sub.clientPid ?? null, project: baseName(sub.cwd) })),
      subscribersTotal: this.subscribers.length,
    }
    if (targets.length === 0) {
      this.dlog.warn('push_no_subscribers', {
        ...fields,
        otherSubscribers: this.subscribers.map((sub) => baseName(sub.cwd)),
        note: 'message is stored as pending; it reaches a session only when one subscribes for this project',
      })
    } else {
      this.dlog.info('push', fields)
    }
  }

  private deliveredProjectIds(message: InboundMessage): string[] {
    return this.projects()
      .filter((project) => routeMessage(message, project.config, this.options.transport.selfIds(), this.sameChat).deliver)
      .map((project) => project.id)
  }

  private projects(): ProjectView[] {
    const map = new Map<string, { id: string; cwd: string }>()
    for (const project of readProjectRegistry(this.options.home)) map.set(project.id, project)
    for (const project of this.store?.listProjects() ?? []) map.set(project.id, project)
    const views: ProjectView[] = []
    for (const project of map.values()) {
      try {
        views.push({ ...project, config: this.projectConfig(project.cwd) })
      } catch (error) {
        this.log(`skip ${project.cwd}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return views
  }

  private requireProject(cwd: string): ProjectView {
    const registered = this.register(cwd)
    const config = this.projectConfig(registered.cwd)
    return { ...registered, config }
  }

  /**
   * A project's links. The project folder's own .whatsapp-links.json wins when
   * this daemon can read it (local mode). A daemon on another machine (remote
   * mode) uses the copy that clients send with each request.
   */
  private projectConfig(cwd: string): ProjectConfig {
    if (fs.existsSync(linksPath(cwd))) return loadConfig(cwd)
    const cached = projectConfigCachePath(this.options.home, cwd)
    if (!fs.existsSync(cached)) return emptyConfig()
    const record = JSON.parse(fs.readFileSync(cached, 'utf8')) as { links?: unknown }
    if (typeof record.links !== 'string') return emptyConfig()
    return parseConfig(JSON.parse(record.links))
  }

  private safeProjectConfig(cwd: string): ProjectConfig {
    try {
      return this.projectConfig(cwd)
    } catch {
      return { links: [], reply: 'ask', sendDelayMs: { min: 600, max: 1800 } }
    }
  }

  private syncProjectConfig(cwd: string, links: unknown): void {
    const file = projectConfigCachePath(this.options.home, cwd)
    try {
      if (links === null) {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file)
          this.dlog.info('project_config_removed', { project: baseName(cwd), cwd })
        }
        return
      }
      if (typeof links !== 'string') return
      parseConfig(JSON.parse(links))
      let previous: string | null = null
      try {
        previous = (JSON.parse(fs.readFileSync(file, 'utf8')) as { links?: string }).links ?? null
      } catch {
        previous = null
      }
      if (previous === links) return
      fs.mkdirSync(projectConfigCacheDir(this.options.home), { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, JSON.stringify({ cwd: path.resolve(cwd), links, updatedAt: new Date(this.now()).toISOString() }, null, 2) + '\n', { mode: 0o600 })
      this.register(cwd)
      this.dlog.info('project_config_synced', { project: baseName(cwd), cwd, bytes: links.length, first: previous === null })
    } catch (error) {
      this.dlog.warn('project_config_rejected', { project: baseName(cwd), cwd, error })
    }
  }

  private logsTail(params: Record<string, unknown>): { entries: unknown[]; total: number } {
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined)
    const filter: LogFilter = {
      sinceMs: typeof params.sinceMs === 'number' ? params.sinceMs : this.now() - 60 * 60 * 1000,
      components: list(params.components),
      events: list(params.events),
      minLevel: typeof params.minLevel === 'string' ? (params.minLevel as LogFilter['minLevel']) : undefined,
      grep: typeof params.grep === 'string' ? params.grep : undefined,
      project: typeof params.project === 'string' ? params.project : undefined,
    }
    const lines = Math.min(Math.max(typeof params.lines === 'number' ? params.lines : 400, 1), 5_000)
    const entries = readEntries(this.options.home, filter)
    return { entries: entries.slice(-lines), total: entries.length }
  }

  /** Media bytes for a client on another machine, in base64 chunks. Same checks as download. */
  private async readMedia(cwd: string, chatJid: string, messageId: string, offset: number, length: number): Promise<unknown> {
    const file = (await this.download(cwd, chatJid, messageId)) as { path: string; mime?: string; bytes?: number }
    const total = fs.statSync(file.path).size
    const size = Math.max(0, Math.min(Math.floor(length), 1024 * 1024, total - offset))
    const buffer = Buffer.alloc(size)
    if (size > 0) {
      const fd = fs.openSync(file.path, 'r')
      try {
        fs.readSync(fd, buffer, 0, size, offset)
      } finally {
        fs.closeSync(fd)
      }
    }
    return {
      name: path.basename(file.path),
      mime: file.mime ?? 'application/octet-stream',
      total,
      offset,
      data: buffer.toString('base64'),
      eof: offset + size >= total,
    }
  }

  private requireOpen(): void {
    if (this.options.transport.status().state !== 'open') {
      throw new Error('WhatsApp is not connected. Run `whatsapp-channel login`, then keep `whatsapp-channel daemon` running.')
    }
  }

  private quoteFor(chatJid: string, messageId: string): QuoteTarget {
    const stored = this.storedMessage(chatJid, messageId)
    if (!stored) {
      return { id: messageId, chatJid, fromMe: false, senderJid: chatJid, body: '', rawKeyJson: null }
    }
    return {
      id: stored.id,
      chatJid: stored.chatJid,
      fromMe: stored.fromMe,
      senderJid: stored.senderJid,
      body: stored.body,
      rawKeyJson: stored.rawKeyJson,
    }
  }

  private send(socket: net.Socket, value: unknown): void {
    if (socket.destroyed) return
    socket.write(`${JSON.stringify(value)}\n`)
  }
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`"${key}" must be a non-empty string.`)
  return value
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`"${key}" must be a string.`)
  return value
}

function optionalNumber(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`"${key}" must be a number.`)
  return value
}


export function publicMessage(message: StoredMessage): Record<string, unknown> {
  return {
    id: message.id,
    chatJid: message.chatJid,
    senderJid: message.senderJid,
    senderPn: message.senderPn,
    senderName: message.senderName,
    body: message.body,
    timestamp: message.timestamp,
    fromMe: message.fromMe,
    isGroup: message.isGroup,
    hasMedia: message.hasMedia,
    mediaKind: message.mediaKind,
    mediaPath: message.mediaPath,
    quoteId: message.quoteId,
  }
}

function parseInbound(value: unknown): InboundMessage {
  if (!value || typeof value !== 'object') throw new Error('message must be an object.')
  const record = value as Record<string, unknown>
  const chatJid = typeof record.chatJid === 'string' ? record.chatJid : ''
  const id = typeof record.id === 'string' ? record.id : `mock-${Date.now()}`
  const body = typeof record.body === 'string' ? record.body : typeof record.text === 'string' ? record.text : ''
  if (!chatJid || !body) throw new Error('message needs chatJid and text.')
  const senderJid = typeof record.senderJid === 'string' ? record.senderJid : chatJid
  const mentioned = Array.isArray(record.mentionedJids) ? record.mentionedJids.filter((item) => typeof item === 'string') : []
  return {
    id,
    chatJid,
    senderJid,
    senderPn: typeof record.senderPn === 'string' ? record.senderPn : null,
    senderName: typeof record.senderName === 'string' ? record.senderName : null,
    body,
    timestamp: typeof record.timestamp === 'number' ? record.timestamp : Date.now(),
    fromMe: record.fromMe === true,
    isGroup: record.isGroup === true || chatJid.endsWith('@g.us'),
    mentionedJids: mentioned as string[],
    hasMedia: record.hasMedia === true,
    mediaKind: typeof record.mediaKind === 'string' ? record.mediaKind : null,
    mediaMime: typeof record.mediaMime === 'string' ? record.mediaMime : null,
    quoteId: typeof record.quoteId === 'string' ? record.quoteId : null,
    rawKey: { remoteJid: chatJid, id, fromMe: record.fromMe === true },
    rawMessage: null,
  }
}

export function projectIdFor(cwd: string): string {
  return projectId(path.resolve(cwd))
}