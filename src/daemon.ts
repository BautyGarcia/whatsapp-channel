import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { presentChats } from './chat-directory.js'
import { loadDesktopNames } from './desktop-names.js'
import { loadConfig, type ProjectConfig } from './config.js'
import { pickDelay, sleep } from './delay.js'
import { senderAllowed } from './jid.js'
import { LidIndex, readSelfProfile, type SelfProfile } from './lid-map.js'
import {
  authDir,
  daemonSocketPath,
  dbPath,
  ensureHome,
  ensureToken,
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
}

type Subscriber = {
  socket: net.Socket
  projectId: string
  send: (value: unknown) => void
}

export type DaemonOptions = {
  home: string
  transport: WhatsAppTransport
  now?: () => number
  delay?: (ms: number) => Promise<void>
  random?: () => number
  log?: (line: string) => void
}

export class Daemon {
  private readonly now: () => number
  private readonly delay: (ms: number) => Promise<void>
  private readonly random: () => number
  private readonly log: (line: string) => void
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
      }
    })
    this.options.transport.onChat((chat) => {
      try {
        this.store?.upsertChat(chat)
      } catch (error) {
        this.log(`chat update failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    this.options.transport.onStatus((status) => {
      this.transportStatus = status
      this.log(`transport ${status.state}${status.detail ? ` (${status.detail})` : ''}`)
    })
    await this.listen()
    this.transportDone = this.options.transport.start()
    this.log(`listening on ${daemonSocketPath(this.options.home)}`)
  }

  async close(): Promise<void> {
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
    const state: SocketState = { authed: false }
    this.sockets.set(socket, state)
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
    socket.on('close', () => {
      this.sockets.delete(socket)
      for (let i = this.subscribers.length - 1; i >= 0; i -= 1) {
        if (this.subscribers[i]?.socket === socket) this.subscribers.splice(i, 1)
      }
    })
    socket.on('error', () => {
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
    void this.dispatch(socket, state, id, method, params)
      .then((result) => {
        if (method === 'shutdown') {
          this.send(socket, { id, ok: true, result })
          setTimeout(() => {
            void this.close()
          }, 30)
          return
        }
        this.send(socket, { id, ok: true, result })
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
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
      return { protocol: 1 }
    }
    if (!state.authed) throw new Error('Send hello before any other request.')
    switch (method) {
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
    if (existing) existing.projectId = project.id
    else {
      this.subscribers.push({
        socket,
        projectId: project.id,
        send: (value) => this.send(socket, value),
      })
    }
    const backlog = this.store?.pendingForProject(project.id, 200) ?? []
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
    return { updated: this.store?.markDelivered(state.projectId, items, this.now()) ?? 0 }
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
        for (const link of loadConfig(project.cwd).links) {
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
    const file = await this.options.transport.download(inbound)
    this.store?.setMedia(stored.chatJid, messageId, file.path, file.mime)
    return file
  }

  private backlogSummary(cwd: string): unknown {
    const project = this.register(cwd)
    const config = safeConfig(project.cwd)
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
        if (inserted) queued.push(message)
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
    const preview = message.body.slice(0, 80)
    this.store?.upsertChat({
      jid: message.chatJid,
      name: this.directoryName(message),
      isGroup: message.isGroup,
      lastMessageAt: message.timestamp,
      preview: null,
    })
    const projects = this.projects().filter((project) => findLink(project.config, message.chatJid, this.sameChat, message.isGroup ? null : message.senderPn))
    if (projects.length === 0) return
    this.store?.upsertChat({
      jid: message.chatJid,
      name: this.directoryName(message),
      isGroup: message.isGroup,
      lastMessageAt: message.timestamp,
      preview,
    })
    this.store?.upsertMessage(message, kind === 'history' ? 'history' : this.options.transport.mode === 'mock' ? 'mock' : 'live')
    if (kind === 'history') return
    const stored = this.store?.getMessage(message.chatJid, message.id)
    if (!stored) return
    for (const project of projects) {
      const decision = routeMessage(message, project.config, this.options.transport.selfIds(), this.sameChat)
      if (!decision.deliver) continue
      const inserted = this.store?.insertPending(project.id, message.id, message.chatJid, this.now())
      if (!inserted) continue
      this.pushToProject(project.id, [stored])
    }
  }

  private pushToProject(projectId: string, messages: StoredMessage[]): void {
    if (messages.length === 0) return
    for (const sub of this.subscribers) {
      if (sub.projectId !== projectId) continue
      for (const message of messages) sub.send({ push: 'message', message })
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
        views.push({ ...project, config: loadConfig(project.cwd) })
      } catch (error) {
        this.log(`skip ${project.cwd}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return views
  }

  private requireProject(cwd: string): ProjectView {
    const registered = this.register(cwd)
    const config = loadConfig(registered.cwd)
    return { ...registered, config }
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

function safeConfig(cwd: string): ProjectConfig {
  try {
    return loadConfig(cwd)
  } catch {
    return { links: [], reply: 'ask', sendDelayMs: { min: 600, max: 1800 } }
  }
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