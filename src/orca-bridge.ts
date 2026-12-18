import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { connectOrStart, type DaemonClient } from './client.js'
import { effectiveReply, loadConfig, type ChatLink, type ProjectConfig } from './config.js'
import { LidIndex } from './lid-map.js'
import { nullLogger, type Logger } from './log.js'
import { MeetingWatcher } from './meeting/announce.js'
import { formatNotification, type ChannelNotification, type NotificationOptions } from './notify.js'
import { DeliveredStore, readOrcaConfig, type OrcaCli, type OrcaProjectBinding } from './orca.js'
import { authDir, linksPath, projectId } from './paths.js'
import { findLink } from './routing.js'
import type { StoredMessage } from './types.js'

export function formatOrcaNotification(
  message: StoredMessage,
  link: ChatLink,
  options: NotificationOptions = {},
): string {
  const base = formatNotification(message, link, options)
  const reply = effectiveReply(options.projectReply ?? 'ask', link)
  const guidance = [
    '',
    '---',
    'Orca Chat UI instructions:',
    `- To interact with WhatsApp, use the whatsapp-channel MCP tools (reply, react, fetch_messages, list_linked_chats, download_attachment) with chat_id="${message.chatJid}" (quote_id="${message.id}" if quoting).`,
    reply === 'ask'
      ? '- Reply mode is ask: draft your proposed WhatsApp reply in this chat and wait for explicit user approval before calling the reply tool.'
      : '- Reply mode is auto: you may call the reply tool when a response is warranted, still following the chat policy.',
    '- For larger features or parallel work, you may delegate implementation to another agent (e.g. Codex or Claude) in a new worktree via Orca orchestration, while keeping client WhatsApp replies in this session.',
  ]
  return `${base.content}${guidance.join('\n')}`
}

export function formatOrcaMeetingNotification(note: ChannelNotification): string {
  const relPath = note.meta.path ? ` (${note.meta.path})` : ''
  return [
    `[WhatsApp Meeting Transcript${relPath}]`,
    '',
    note.content,
    '',
    '---',
    'Orca Chat UI instructions:',
    '- Follow the meeting-notes workflow: keep the original transcript untouched, write .corrected.md and .summary.md next to it, and never invent content that was not in the recording.',
  ].join('\n')
}

export type OrcaBridgeOptions = {
  home: string
  orca: OrcaCli
  connect?: () => Promise<DaemonClient>
  reconnect?: { minMs?: number; maxMs?: number }
  deliveryRetry?: { minMs?: number; maxMs?: number; maxAttempts?: number }
  heartbeatMs?: number
  linksWatchMs?: number
  meetingsWatchMs?: number
  /** How often to reload orca.json for newly linked/unlinked projects. 0 disables hot reload. */
  configReloadMs?: number
  logger?: Logger
}

class ProjectBridge {
  private stopped = false
  private currentClient: DaemonClient | null = null
  private clientPromise: Promise<DaemonClient> | null = null
  private subscribed = false
  private subscribing: Promise<DaemonClient> | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectAttempt = 0
  private disconnectedAt: number | null = null
  private readonly pushBound = new WeakSet<DaemonClient>()
  private readonly inflight = new Set<string>()
  private queue: Promise<void> = Promise.resolve()
  private readonly meetings: MeetingWatcher
  private readonly heartbeat: NodeJS.Timeout
  private readonly linksWatch: NodeJS.Timeout
  private linksMtime: number | null
  private readonly lidIndex: LidIndex
  private readonly projId: string

  constructor(
    public readonly binding: OrcaProjectBinding,
    private readonly options: OrcaBridgeOptions,
    private readonly delivered: DeliveredStore,
    private readonly log: Logger,
  ) {
    this.projId = projectId(binding.cwd)
    this.lidIndex = new LidIndex(authDir(options.home))
    this.linksMtime = linksMtimeOf(binding.cwd)

    this.meetings = new MeetingWatcher({
      cwd: binding.cwd,
      home: options.home,
      intervalMs: options.meetingsWatchMs ?? 10_000,
      emit: async (note, file) => {
        await this.enqueue(async () => {
          const text = formatOrcaMeetingNotification(note)
          await this.sendWithRetry(text, { kind: 'meeting', file })
          this.log.info('orca_meeting_delivered', {
            cwd: binding.cwd,
            sessionId: binding.sessionId,
            file,
            contentLen: text.length,
          })
        })
      },
      onError: (error, file) => this.log.warn('orca_meeting_failed', { cwd: binding.cwd, file, error }),
    })

    const heartbeatMs = options.heartbeatMs ?? 30_000
    this.heartbeat = setInterval(() => {
      const daemon = this.currentClient
      if (this.stopped || !daemon || !daemon.alive || !this.subscribed) return
      daemon.request('ping', {}, Math.min(10_000, heartbeatMs)).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (/timed out/i.test(message)) {
          this.log.warn('orca_heartbeat_timeout', { cwd: binding.cwd })
          daemon.destroy()
        }
      })
    }, heartbeatMs)
    this.heartbeat.unref?.()

    this.linksWatch = setInterval(() => {
      const next = linksMtimeOf(binding.cwd)
      if (next === this.linksMtime) return
      this.linksMtime = next
      const daemon = this.currentClient
      if (!daemon || !daemon.alive) return
      daemon.request('register_project', { cwd: binding.cwd }).then(
        () => this.log.info('orca_links_synced', { cwd: binding.cwd, exists: next !== null }),
        (error: unknown) => this.log.warn('orca_links_sync_failed', { cwd: binding.cwd, error }),
      )
    }, options.linksWatchMs ?? 5_000)
    this.linksWatch.unref?.()
  }

  async start(): Promise<void> {
    if (this.options.meetingsWatchMs !== 0) this.meetings.start()
    try {
      await this.ensureSubscribed()
    } catch (error) {
      this.onDaemonLost('initial_subscribe_failed', error)
    }
  }

  stop(): void {
    this.stopped = true
    this.meetings.stop()
    clearInterval(this.heartbeat)
    clearInterval(this.linksWatch)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.currentClient?.close()
    this.currentClient = null
    this.clientPromise = null
  }

  private sameChat(left: string, right: string): boolean {
    this.lidIndex.reloadIfStale()
    return this.lidIndex.sameChat(left, right)
  }

  private connectDaemon(): Promise<DaemonClient> {
    if (this.options.connect) return this.options.connect()
    return connectOrStart({
      home: this.options.home,
      mock: process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock',
      logger: this.log,
    })
  }

  private async client(): Promise<DaemonClient> {
    if (!this.clientPromise) {
      this.clientPromise = this.connectDaemon()
        .then((connected) => {
          this.currentClient = connected
          connected.onClose(() => {
            if (this.currentClient === connected || this.currentClient === null) {
              this.onDaemonLost('socket_closed')
            }
          })
          return connected
        })
        .catch((error) => {
          this.clientPromise = null
          throw error
        })
    }
    const current = await this.clientPromise
    if (!current.alive) {
      this.clientPromise = null
      this.subscribed = false
      this.currentClient = null
      return this.client()
    }
    return current
  }

  private onDaemonLost(reason: string, error?: unknown): void {
    if (this.stopped) return
    if (this.disconnectedAt === null) this.disconnectedAt = Date.now()
    this.subscribed = false
    this.clientPromise = null
    this.currentClient = null
    this.log.warn('orca_daemon_lost', { cwd: this.binding.cwd, reason, error })
    this.scheduleReconnect(reason)
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped || this.reconnectTimer) return
    const minMs = this.options.reconnect?.minMs ?? 1_000
    const maxMs = this.options.reconnect?.maxMs ?? 30_000
    const base = Math.min(maxMs, minMs * 2 ** Math.min(this.reconnectAttempt, 16))
    const delayMs = Math.max(0, Math.round(base * (0.8 + Math.random() * 0.4)))
    this.reconnectAttempt += 1
    const attempt = this.reconnectAttempt
    this.log.info('orca_reconnect_scheduled', { cwd: this.binding.cwd, attempt, delayMs, reason })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      this.ensureSubscribed().catch((error: unknown) => {
        this.log.warn('orca_reconnect_failed', { cwd: this.binding.cwd, attempt, error })
        this.clientPromise = null
        this.scheduleReconnect('retry')
      })
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private async ensureSubscribed(): Promise<DaemonClient> {
    const daemon = await this.client()
    if (this.subscribed && daemon.alive) return daemon
    if (!this.subscribing) {
      this.subscribing = this.subscribe().finally(() => {
        this.subscribing = null
      })
    }
    return this.subscribing
  }

  private async subscribe(): Promise<DaemonClient> {
    const daemon = await this.client()
    if (this.subscribed && daemon.alive) return daemon
    if (!this.pushBound.has(daemon)) {
      this.pushBound.add(daemon)
      daemon.onPush((message) => {
        void this.handleMessage(message, { late: false }).catch((error) => {
          this.log.error('orca_push_failed', { cwd: this.binding.cwd, id: message?.id, error })
        })
      })
    }
    const sessionId = randomUUID()
    const result = await daemon.request<{ backlog: StoredMessage[] }>('subscribe', {
      cwd: this.binding.cwd,
      sessionId,
    })
    this.subscribed = true
    this.disconnectedAt = null
    this.reconnectAttempt = 0
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.log.info('orca_subscribed', {
      cwd: this.binding.cwd,
      orcaSessionId: this.binding.sessionId,
      backlog: (result.backlog ?? []).length,
    })
    for (const message of result.backlog ?? []) {
      if (this.stopped) break
      try {
        await this.handleMessage(message, { late: true })
      } catch (error) {
        this.log.warn('orca_backlog_failed', { cwd: this.binding.cwd, id: message.id, error })
        if (!daemon.alive) break
      }
    }
    return daemon
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async handleMessage(message: StoredMessage, delivery: { late: boolean }): Promise<void> {
    const key = `${this.projId}/${message.chatJid}/${message.id}`
    if (this.inflight.has(key)) return
    this.inflight.add(key)
    try {
      await this.enqueue(async () => {
        if (this.stopped) return
        if (this.delivered.has(key)) {
          await this.ackMessage(message)
          this.log.info('orca_skip_duplicate_reacked', { cwd: this.binding.cwd, id: message.id, chat: message.chatJid })
          return
        }
        const config = readConfigSafe(this.binding.cwd, this.log)
        const link =
          findLink(config, message.chatJid, (a, b) => this.sameChat(a, b), message.isGroup ? null : message.senderPn) ??
          (message.linkChat ? (config.links.find((item) => item.chat === message.linkChat) ?? null) : null)
        if (!link) {
          this.log.warn('orca_skip_no_link', { cwd: this.binding.cwd, id: message.id, chat: message.chatJid })
          return
        }
        let recent: StoredMessage[] = []
        try {
          const daemon = await this.client()
          const history = await daemon.request<{ messages?: StoredMessage[] }>('fetch_messages', {
            cwd: this.binding.cwd,
            chatJid: message.chatJid,
            limit: 16,
          })
          recent = Array.isArray(history.messages) ? history.messages : []
        } catch (error) {
          this.log.warn('orca_context_failed', { cwd: this.binding.cwd, id: message.id, error })
        }
        const text = formatOrcaNotification(message, link, {
          projectReply: config.reply,
          recent,
          late: delivery.late,
        })
        await this.sendWithRetry(text, { kind: 'whatsapp', id: message.id, chat: message.chatJid })
        // Persist dedup BEFORE ack so a socket drop before ack never causes a double send.
        this.delivered.mark(key)
        await this.ackMessage(message)
        this.log.info('orca_message_delivered', {
          cwd: this.binding.cwd,
          sessionId: this.binding.sessionId,
          id: message.id,
          chat: message.chatJid,
          late: delivery.late,
        })
      })
    } finally {
      this.inflight.delete(key)
    }
  }

  private async ackMessage(message: StoredMessage): Promise<void> {
    try {
      const daemon = await this.client()
      await daemon.request('ack', { ids: [{ id: message.id, chatJid: message.chatJid }] })
    } catch (error) {
      this.log.warn('orca_ack_failed', { cwd: this.binding.cwd, id: message.id, error })
    }
  }

  private async sendWithRetry(text: string, meta: Record<string, unknown>): Promise<void> {
    const minMs = this.options.deliveryRetry?.minMs ?? 2_000
    const maxMs = this.options.deliveryRetry?.maxMs ?? 30_000
    const maxAttempts = this.options.deliveryRetry?.maxAttempts ?? 12
    let lastError: unknown = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.stopped) throw new Error('Orca bridge stopped.')
      try {
        await this.options.orca.send(this.binding.sessionId, text)
        return
      } catch (error) {
        lastError = error
        const delayMs = Math.min(maxMs, minMs * 2 ** (attempt - 1))
        this.log.warn('orca_send_retry', {
          cwd: this.binding.cwd,
          sessionId: this.binding.sessionId,
          attempt,
          maxAttempts,
          delayMs,
          ...meta,
          error,
        })
        if (attempt < maxAttempts) await sleep(delayMs)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
}

export class OrcaBridge {
  private readonly log: Logger
  private readonly delivered: DeliveredStore
  private readonly bridges = new Map<string, ProjectBridge>()
  private reloadTimer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(private readonly options: OrcaBridgeOptions) {
    this.log = options.logger ?? nullLogger
    this.delivered = new DeliveredStore(options.home)
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.syncBindings()
    const reloadMs = this.options.configReloadMs ?? 3_000
    if (reloadMs > 0) {
      this.reloadTimer = setInterval(() => {
        void this.syncBindings().catch((error) => this.log.warn('orca_config_reload_failed', { error }))
      }, reloadMs)
      this.reloadTimer.unref?.()
    }
  }

  async syncBindings(): Promise<void> {
    if (this.stopped) return
    const config = readOrcaConfig(this.options.home)
    const desired = new Map<string, OrcaProjectBinding>()
    for (const binding of config.projects) {
      desired.set(path.resolve(binding.cwd), binding)
    }
    // Stop removed or re-bound projects
    for (const [cwd, existing] of this.bridges) {
      const next = desired.get(cwd)
      if (!next || next.sessionId !== existing.binding.sessionId) {
        this.log.info('orca_project_unloaded', { cwd, sessionId: existing.binding.sessionId })
        existing.stop()
        this.bridges.delete(cwd)
      }
    }
    // Start new bindings
    const starts: Promise<void>[] = []
    for (const [cwd, binding] of desired) {
      if (this.bridges.has(cwd)) continue
      const bridge = new ProjectBridge(binding, this.options, this.delivered, this.log)
      this.bridges.set(cwd, bridge)
      this.log.info('orca_project_loaded', { cwd, sessionId: binding.sessionId })
      starts.push(bridge.start())
    }
    await Promise.all(starts)
  }

  activeProjects(): OrcaProjectBinding[] {
    return Array.from(this.bridges.values()).map((bridge) => bridge.binding)
  }

  stop(): void {
    this.stopped = true
    if (this.reloadTimer) clearInterval(this.reloadTimer)
    this.reloadTimer = null
    for (const bridge of this.bridges.values()) bridge.stop()
    this.bridges.clear()
  }
}

function readConfigSafe(cwd: string, log: Logger): ProjectConfig {
  try {
    return loadConfig(cwd)
  } catch (error) {
    log.error('orca_config_read_failed', { cwd, error })
    return { links: [], reply: 'ask', sendDelayMs: { min: 600, max: 1800 } }
  }
}

function linksMtimeOf(cwd: string): number | null {
  try {
    return fs.statSync(linksPath(cwd)).mtimeMs
  } catch {
    return null
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
