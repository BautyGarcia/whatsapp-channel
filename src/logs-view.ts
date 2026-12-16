import fs from 'node:fs'
import path from 'node:path'
import { artDay, logsDir, type LogLevel } from './log.js'

export type LogEntry = {
  ts: string
  art: string
  level: LogLevel
  component: string
  pid: number
  event: string
  [key: string]: unknown
}

export type LogFilter = {
  sinceMs?: number
  components?: string[]
  events?: string[]
  minLevel?: LogLevel
  grep?: string
  project?: string
}

const RANK: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export function parseSince(text: string, now = Date.now()): number {
  const match = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(text.trim())
  if (!match) throw new Error(`--since needs a duration like 30m, 2h or 1d (got "${text}").`)
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(match[2] as string).toLowerCase() as 's' | 'm' | 'h' | 'd']
  return now - Number(match[1]) * unit
}

export function listLogFiles(home: string): string[] {
  const dir = logsDir(home)
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^[A-Za-z0-9._-]+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort()
      .map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

/** Files whose day is on or after the day of `sinceMs` (minus one day, because dates are ART). */
export function filesSince(files: string[], sinceMs: number | undefined): string[] {
  if (sinceMs === undefined) return files
  const cutoff = artDay(new Date(sinceMs - 24 * 60 * 60 * 1000))
  return files.filter((file) => {
    const match = /(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
    return match ? (match[1] as string) >= cutoff : true
  })
}

export function parseLine(line: string): LogEntry | null {
  if (!line.trim()) return null
  try {
    const parsed = JSON.parse(line) as LogEntry
    return parsed && typeof parsed === 'object' && typeof parsed.ts === 'string' ? parsed : null
  } catch {
    return null
  }
}

export function matches(entry: LogEntry, filter: LogFilter, fileName = ''): boolean {
  if (filter.sinceMs !== undefined && Date.parse(entry.ts) < filter.sinceMs) return false
  if (filter.components?.length && !filter.components.includes(entry.component)) return false
  if (filter.events?.length && !filter.events.includes(entry.event)) return false
  if (filter.minLevel && (RANK[entry.level] ?? 0) < (RANK[filter.minLevel] ?? 0)) return false
  if (filter.project) {
    const project = String(entry.project ?? '')
    if (!project.includes(filter.project) && !fileName.includes(filter.project)) return false
  }
  if (filter.grep && !JSON.stringify(entry).toLowerCase().includes(filter.grep.toLowerCase())) return false
  return true
}

export function readEntries(home: string, filter: LogFilter): LogEntry[] {
  const out: { entry: LogEntry; order: number }[] = []
  let order = 0
  for (const file of filesSince(listLogFiles(home), filter.sinceMs)) {
    const name = path.basename(file)
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const entry = parseLine(line)
      if (entry && matches(entry, filter, name)) out.push({ entry, order: order++ })
    }
  }
  out.sort((a, b) => Date.parse(a.entry.ts) - Date.parse(b.entry.ts) || a.order - b.order)
  return out.map((item) => item.entry)
}

const CORE = new Set(['ts', 'art', 'level', 'component', 'pid', 'event'])
const COLORS: Record<string, string> = { debug: '\x1b[90m', info: '\x1b[0m', warn: '\x1b[33m', error: '\x1b[31m' }

function formatValue(value: unknown): string {
  if (typeof value === 'string') return /[\s"=]/.test(value) || value === '' ? JSON.stringify(value) : value
  if (value === undefined) return 'undefined'
  return JSON.stringify(value)
}

export function formatEntry(entry: LogEntry, options: { color?: boolean; withDate?: boolean } = {}): string {
  const art = String(entry.art ?? '')
  const time = options.withDate === false ? art.slice(11) : art.slice(5)
  const fields = Object.entries(entry)
    .filter(([key, value]) => !CORE.has(key) && value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join(' ')
  const text = `${time} ${entry.level.toUpperCase().padEnd(5)} ${entry.component}[${entry.pid}] ${entry.event}${fields ? ` ${fields}` : ''}`
  if (!options.color) return text
  return `${COLORS[entry.level] ?? ''}${text}\x1b[0m`
}
