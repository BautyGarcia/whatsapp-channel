import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { logsDir, nullLogger, type Logger } from './log.js'
import { clientSocketPath, daemonSocketPath, ensureToken, linksPath, remoteConfig } from './paths.js'
import type { StoredMessage } from './types.js'

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export class DaemonClient {
  private readonly pending = new Map<string, Pending>()
  private buffer = ''
  private seq = 1
  private readonly pushHandlers: ((message: StoredMessage) => void)[] = []
  private readonly closeHandlers: (() => void)[] = []
  alive = true
  private readonly connectedAt = Date.now()
  private lastError: string | null = null

  private constructor(
    private readonly socket: net.Socket,
    private readonly logger: Logger = nullLogger,
  ) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.onData(chunk))
    socket.on('close', (hadError: boolean) => {
      this.alive = false
      this.logger.warn('socket_closed', {
        hadError,
        lastError: this.lastError,
        connectedForSec: Math.round((Date.now() - this.connectedAt) / 1000),
        pendingRequests: this.pending.size,
        note: 'the daemon connection is gone; the MCP reconnects with backoff and resubscribes',
      })
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`Daemon closed while waiting for ${id}.`))
      }
      this.pending.clear()
      for (const handler of this.closeHandlers) {
        try {
          handler()
        } catch {
          // a close handler must not break the others
        }
      }
    })
    socket.on('error', (error) => {
      this.lastError = `${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}`.trim()
      this.logger.warn('socket_error', { error: this.lastError })
      socket.destroy()
    })
  }

  static async connect(home: string, timeoutMs = 2000, logger: Logger = nullLogger): Promise<DaemonClient> {
    const started = Date.now()
    const sockPath = clientSocketPath(home)
    let socket: net.Socket
    try {
      socket = await connectSocket(sockPath, timeoutMs)
    } catch (error) {
      logger.warn('connect_failed', { sockPath, timeoutMs, ms: Date.now() - started, error })
      throw error
    }
    const client = new DaemonClient(socket, logger)
    try {
      await client.request('hello', { token: ensureToken(home), clientPid: process.pid })
    } catch (error) {
      logger.warn('hello_failed', { ms: Date.now() - started, error })
      socket.destroy()
      throw error
    }
    logger.info('connected', { sockPath, ms: Date.now() - started })
    return client
  }

  onPush(handler: (message: StoredMessage) => void): void {
    this.pushHandlers.push(handler)
  }

  /** Called once when the socket to the daemon closes (daemon exit, tunnel drop, sleep). */
  onClose(handler: () => void): void {
    if (!this.alive) {
      queueMicrotask(handler)
      return
    }
    this.closeHandlers.push(handler)
  }

  /** Drop the connection now, for example when a heartbeat times out on a half-open tunnel. */
  destroy(): void {
    this.socket.destroy()
  }

  async request<T>(method: string, params?: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    if (!this.alive) throw new Error('Daemon connection is closed.')
    const id = String(this.seq++)
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Daemon request ${method} timed out.`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
    })
    this.socket.write(`${JSON.stringify({ id, method, params: withLinks(params ?? {}) })}\n`)
    return result
  }

  close(): void {
    this.socket.end()
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (line.trim()) this.onLine(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let parsed: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown; push?: unknown; message?: unknown }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (parsed.push === 'message' && parsed.message && typeof parsed.message === 'object') {
      for (const handler of this.pushHandlers) handler(parsed.message as StoredMessage)
      return
    }
    if (typeof parsed.id !== 'string') return
    const pending = this.pending.get(parsed.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(parsed.id)
    if (parsed.ok === true) pending.resolve(parsed.result)
    else pending.reject(new Error(typeof parsed.error === 'string' ? parsed.error : 'Daemon request failed.'))
  }
}

/**
 * Every request that names a project carries that project's links file, so a
 * daemon on another machine (remote mode) routes with the same config the
 * user edits locally. null means the project has no links file.
 */
export function withLinks(params: Record<string, unknown>): Record<string, unknown> {
  if (typeof params.cwd !== 'string' || 'links' in params) return params
  try {
    const file = linksPath(params.cwd)
    return { ...params, links: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null }
  } catch {
    return params
  }
}

function connectSocket(sockPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Timed out connecting to ${sockPath}`))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export type ConnectOptions = {
  home: string
  mock?: boolean
  timeoutMs?: number
  /** When false, fail immediately if the daemon is down. SessionStart uses this. */
  autostart?: boolean
  logger?: Logger
}

export async function connectOrStart(options: ConnectOptions): Promise<DaemonClient> {
  const logger = options.logger ?? nullLogger
  const remote = remoteConfig(options.home)
  if (remote) {
    // Remote mode: the daemon lives on another machine behind an SSH tunnel. Never start one here.
    const deadline = Date.now() + (options.autostart === false ? (options.timeoutMs ?? 400) : (options.timeoutMs ?? 3_000))
    let last: unknown = null
    do {
      try {
        return await DaemonClient.connect(options.home, 1_000, logger)
      } catch (error) {
        last = error
        if (options.autostart === false) break
        await sleep(250)
      }
    } while (Date.now() < deadline)
    logger.warn('remote_unreachable', { socket: remote.socket, host: remote.host ?? null, error: last })
    throw new Error(
      `Remote WhatsApp daemon unreachable at ${remote.socket}${remote.host ? ` (tunnel to ${remote.host})` : ''}: ${last instanceof Error ? last.message : String(last)}. Check the tunnel with: whatsapp-channel remote status`,
    )
  }
  const first = options.autostart === false ? (options.timeoutMs ?? 400) : (options.timeoutMs ?? 500)
  try {
    return await DaemonClient.connect(options.home, first, logger)
  } catch (error) {
    if (options.autostart === false) throw error
    const childPid = spawnDaemon({
      home: options.home,
      mock: options.mock === true || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock',
      logger,
    })
    logger.warn('daemon_autostart', { reason: error instanceof Error ? error.message : String(error), childPid })
    const deadline = Date.now() + (options.timeoutMs ?? 8_000)
    let last: unknown = error
    while (Date.now() < deadline) {
      await sleep(200)
      try {
        return await DaemonClient.connect(options.home, 500, logger)
      } catch (next) {
        last = next
      }
    }
    logger.error('daemon_autostart_failed', { error: last })
    throw new Error(`Could not start the WhatsApp daemon: ${last instanceof Error ? last.message : String(last)}`)
  }
}

/**
 * Background daemons keep their raw stdout/stderr in logs/daemon-stdio.log
 * (anything that is not a structured log line: stray prints, Node crash text).
 */
export function spawnDaemon(options: { home: string; mock: boolean; foreground?: boolean; logger?: Logger }): number | undefined {
  const remote = remoteConfig(options.home)
  if (remote) {
    options.logger?.error('daemon_spawn_refused_remote', { socket: remote.socket, host: remote.host ?? null })
    throw new Error(`Refusing to start a local daemon: remote mode is configured (${remote.socket}). The daemon runs on ${remote.host ?? 'the remote host'}.`)
  }
  const entry = daemonEntry()
  const args = [...entry.args, '--home', options.home]
  if (options.mock) args.push('--mock')
  if (options.foreground) args.push('--foreground')
  let stdio: 'inherit' | 'ignore' | ['ignore', number, number] = options.foreground ? 'inherit' : 'ignore'
  let stdioFd: number | null = null
  if (!options.foreground) {
    try {
      const dir = logsDir(options.home)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = path.join(dir, 'daemon-stdio.log')
      try {
        if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.old`)
      } catch {
        // no file yet
      }
      stdioFd = fs.openSync(file, 'a', 0o600)
      stdio = ['ignore', stdioFd, stdioFd]
    } catch {
      stdio = 'ignore'
    }
  }
  const child = spawn(entry.exec, args, {
    detached: !options.foreground,
    stdio,
    env: {
      ...process.env,
      WHATSAPP_CHANNEL_HOME: options.home,
      WHATSAPP_CHANNEL_SPAWNED_BY: `pid=${process.pid} cwd=${process.cwd()} argv=${process.argv.slice(1, 3).join(' ')}`.slice(0, 300),
    },
  })
  if (stdioFd !== null) {
    try {
      fs.closeSync(stdioFd)
    } catch {
      // ignore
    }
  }
  child.on('error', (error) => options.logger?.error('daemon_spawn_error', { error }))
  options.logger?.info('daemon_spawned', { childPid: child.pid ?? null, exec: entry.exec, args })
  if (!options.foreground) child.unref()
  return child.pid
}

function daemonEntry(): { exec: string; args: string[] } {
  const js = fileURLToPath(new URL('./daemon-main.js', import.meta.url))
  const ts = fileURLToPath(new URL('./daemon-main.ts', import.meta.url))
  if (fs.existsSync(js)) return { exec: process.execPath, args: [js] }
  if (fs.existsSync(ts)) return { exec: process.execPath, args: ['--import', 'tsx', ts] }
  throw new Error('Cannot find daemon-main. Build the project or run from the TypeScript sources.')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}