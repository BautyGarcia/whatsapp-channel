import fs from 'node:fs'
import path from 'node:path'

/**
 * Structured diagnostic log: one JSON object per line, written synchronously so
 * a crash still leaves a trace. Every process (daemon, each MCP, hook, CLI)
 * writes its own file under <home>/logs/.
 *
 * WHATSAPP_CHANNEL_DEBUG controls verbosity:
 *   unset / 1 / true / debug  -> everything (default during the test period)
 *   info                      -> lifecycle, routing, errors (no per-message detail)
 *   warn / 0 / off / false    -> only warnings and errors (crash traces always stay)
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type Component = 'daemon' | 'mcp' | 'transport' | 'hook' | 'cli' | 'orca'
export type LogFields = Record<string, unknown>

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const CORE_KEYS = new Set(['ts', 'art', 'level', 'component', 'pid', 'event'])
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024
const DEFAULT_RETENTION_DAYS = 14

export function resolveLevel(raw: string | undefined = process.env.WHATSAPP_CHANNEL_DEBUG): LogLevel {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === '' || ['1', 'true', 'on', 'yes', 'verbose', 'debug', 'all'].includes(value)) return 'debug'
  if (value === 'info') return 'info'
  return 'warn' // 0, off, false, no, quiet, warn, anything else
}

export function logsDir(home: string): string {
  return path.join(home, 'logs')
}

const artFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Buenos_Aires',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

/** "2026-12-10 13:14:15.123" in America/Buenos_Aires. */
export function formatArt(date: Date): string {
  const parts = artFormatter.format(date).replace(',', '')
  return `${parts}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

export function artDay(date: Date): string {
  return formatArt(date).slice(0, 10)
}

export function logFileName(prefix: string, day: string): string {
  return `${prefix}-${day}.jsonl`
}

export function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'unknown'
}

const SENSITIVE_KEY =
  /(priv(ate)?key|secret|token|password|passphrase|mediakey|keypair|identitykey|prekey|signedkey|enckey|mackey|cipher|ratchet|chain|^key$|^data$)/i

/** Make a value safe and small for the log: no key material, no raw bytes, bounded size. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…(+${value.length - 300})` : value
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value instanceof Uint8Array) return `[bytes ${value.length}]`
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code
    return {
      name: value.name,
      message: redact(value.message, depth + 1),
      ...(code !== undefined ? { code: redact(code, depth + 1) } : {}),
      stack: value.stack ? value.stack.split('\n').slice(0, 12).join('\n').slice(0, 2000) : undefined,
    }
  }
  if (depth >= 4) return '[deep]'
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => redact(item, depth + 1))
    if (value.length > 20) items.push(`…(+${value.length - 20} more)`)
    return items
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 40) {
        out['…'] = 'more keys'
        break
      }
      count += 1
      out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(item, depth + 1)
    }
    return out
  }
  return String(value)
}

export interface Logger {
  readonly component: Component
  readonly level: LogLevel
  debug(event: string, fields?: LogFields): void
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
  /** Same file and level, another component label (for example transport inside the daemon). */
  child(component: Component): Logger
  /** Path of the file a write would go to right now, or null for the null logger. */
  filePath(): string | null
}

const noop = () => {}
export const nullLogger: Logger = {
  component: 'daemon',
  level: 'error',
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  child: () => nullLogger,
  filePath: () => null,
}

export type LoggerOptions = {
  home: string
  component: Component
  /** File name prefix, for example "daemon" or "mcp-client-project". */
  file: string
  level?: LogLevel
  maxBytes?: number
  retentionDays?: number
  /** Fields added to every record from this logger. */
  base?: LogFields
  now?: () => Date
}

type Shared = {
  dir: string
  prefix: string
  level: LogLevel
  maxBytes: number
  now: () => Date
  base: LogFields
  day: string
  bytes: number
  capped: boolean
}

export function createLogger(options: LoggerOptions): Logger {
  const shared: Shared = {
    dir: logsDir(options.home),
    prefix: options.file,
    level: options.level ?? resolveLevel(),
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    now: options.now ?? (() => new Date()),
    base: options.base ?? {},
    day: '',
    bytes: 0,
    capped: false,
  }
  try {
    fs.mkdirSync(shared.dir, { recursive: true, mode: 0o700 })
    prune(shared.dir, options.retentionDays ?? DEFAULT_RETENTION_DAYS, shared.now())
  } catch {
    // Logging must never take the process down.
  }
  return makeLogger(shared, options.component)
}

function makeLogger(shared: Shared, component: Component): Logger {
  const write = (level: LogLevel, event: string, fields?: LogFields): void => {
    if (RANK[level] < RANK[shared.level]) return
    try {
      const date = shared.now()
      const day = artDay(date)
      const file = path.join(shared.dir, logFileName(shared.prefix, day))
      if (day !== shared.day) {
        shared.day = day
        shared.capped = false
        try {
          shared.bytes = fs.statSync(file).size
        } catch {
          shared.bytes = 0
        }
      }
      // Size cap: past the cap only warnings and errors keep going, up to twice the cap.
      if (shared.bytes > shared.maxBytes && RANK[level] < RANK.warn) {
        if (!shared.capped) {
          shared.capped = true
          appendLine(shared, file, record(shared, component, date, 'warn', 'log_cap_reached', { maxBytes: shared.maxBytes }))
        }
        return
      }
      if (shared.bytes > shared.maxBytes * 2) return
      appendLine(shared, file, record(shared, component, date, level, event, fields))
    } catch {
      // ignore
    }
  }
  return {
    component,
    level: shared.level,
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
    child: (next) => makeLogger(shared, next),
    filePath: () => path.join(shared.dir, logFileName(shared.prefix, artDay(shared.now()))),
  }
}

function record(shared: Shared, component: Component, date: Date, level: LogLevel, event: string, fields?: LogFields): string {
  const out: Record<string, unknown> = {
    ts: date.toISOString(),
    art: formatArt(date),
    level,
    component,
    pid: process.pid,
    event,
  }
  for (const source of [shared.base, fields ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      const safeKey = CORE_KEYS.has(key) ? `field_${key}` : key
      out[safeKey] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(value)
    }
  }
  return JSON.stringify(out)
}

function appendLine(shared: Shared, file: string, line: string): void {
  try {
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    fs.mkdirSync(shared.dir, { recursive: true, mode: 0o700 })
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 })
  }
  shared.bytes += Buffer.byteLength(line) + 1
}

function prune(dir: string, days: number, now: Date): void {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(jsonl|log)$/.test(name)) continue
    const file = path.join(dir, name)
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file)
    } catch {
      // ignore
    }
  }
}

/** Last parseable record of the newest file for a prefix. Used to tell how the previous run ended. */
export function readLastRecord(home: string, prefix: string): Record<string, unknown> | null {
  try {
    const dir = logsDir(home)
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${prefix}-`) && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name.slice(prefix.length + 1)))
      .sort()
    for (let i = files.length - 1; i >= 0; i -= 1) {
      const file = path.join(dir, files[i] as string)
      const size = fs.statSync(file).size
      if (size === 0) continue
      const length = Math.min(size, 64 * 1024)
      const fd = fs.openSync(file, 'r')
      try {
        const buffer = Buffer.alloc(length)
        fs.readSync(fd, buffer, 0, length, size - length)
        const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim())
        for (let j = lines.length - 1; j >= 0; j -= 1) {
          try {
            return JSON.parse(lines[j] as string) as Record<string, unknown>
          } catch {
            // partial first line
          }
        }
      } finally {
        fs.closeSync(fd)
      }
    }
  } catch {
    // no logs yet
  }
  return null
}
