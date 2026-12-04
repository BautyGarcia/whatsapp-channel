import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { daemonSocketPath, ensureToken } from './paths.js'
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
  alive = true

  private constructor(private readonly socket: net.Socket) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.onData(chunk))
    socket.on('close', () => {
      this.alive = false
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`Daemon closed while waiting for ${id}.`))
      }
      this.pending.clear()
    })
    socket.on('error', () => {
      socket.destroy()
    })
  }

  static async connect(home: string, timeoutMs = 2000): Promise<DaemonClient> {
    const socket = await connectSocket(daemonSocketPath(home), timeoutMs)
    const client = new DaemonClient(socket)
    await client.request('hello', { token: ensureToken(home) })
    return client
  }

  onPush(handler: (message: StoredMessage) => void): void {
    this.pushHandlers.push(handler)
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
    this.socket.write(`${JSON.stringify({ id, method, params: params ?? {} })}\n`)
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
}

export async function connectOrStart(options: ConnectOptions): Promise<DaemonClient> {
  const first = options.autostart === false ? (options.timeoutMs ?? 400) : (options.timeoutMs ?? 500)
  try {
    return await DaemonClient.connect(options.home, first)
  } catch (error) {
    if (options.autostart === false) throw error
    spawnDaemon({ home: options.home, mock: options.mock === true || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock' })
    const deadline = Date.now() + (options.timeoutMs ?? 8_000)
    let last: unknown = error
    while (Date.now() < deadline) {
      await sleep(200)
      try {
        return await DaemonClient.connect(options.home, 500)
      } catch (next) {
        last = next
      }
    }
    throw new Error(`Could not start the WhatsApp daemon: ${last instanceof Error ? last.message : String(last)}`)
  }
}

export function spawnDaemon(options: { home: string; mock: boolean; foreground?: boolean }): void {
  const entry = daemonEntry()
  const args = [...entry.args, '--home', options.home]
  if (options.mock) args.push('--mock')
  if (options.foreground) args.push('--foreground')
  const child = spawn(entry.exec, args, {
    detached: !options.foreground,
    stdio: options.foreground ? 'inherit' : 'ignore',
    env: { ...process.env, WHATSAPP_CHANNEL_HOME: options.home },
  })
  if (!options.foreground) child.unref()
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