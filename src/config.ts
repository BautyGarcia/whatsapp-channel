import fs from 'node:fs'
import { linksPath } from './paths.js'

export type LinkMode = 'all' | 'mentions'
export type ReplyMode = 'ask' | 'auto'

export type ChatLink = {
  chat: string
  label: string
  mode: LinkMode
  allow: string[]
  /** Overrides the project reply mode for this chat only. */
  reply?: ReplyMode
  /** How, when, and why to write in this chat. Shown to the agent. */
  policy?: string
}

export type SendDelay = { min: number; max: number }

export type ProjectConfig = {
  links: ChatLink[]
  reply: ReplyMode
  sendDelayMs: SendDelay
}

export const DEFAULT_DELAY: SendDelay = { min: 600, max: 1800 }
export const MAX_DELAY_MS = 60_000

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export function emptyConfig(): ProjectConfig {
  return { links: [], reply: 'ask', sendDelayMs: { ...DEFAULT_DELAY } }
}

export function parseConfig(raw: unknown): ProjectConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('Config must be a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  const linksRaw = obj.links === undefined ? [] : obj.links
  if (!Array.isArray(linksRaw)) throw new ConfigError('"links" must be an array.')
  const links = linksRaw.map((entry, index) => parseLink(entry, index))
  const reply = obj.reply === undefined ? 'ask' : parseReply(obj.reply)
  const sendDelayMs = obj.sendDelayMs === undefined ? { ...DEFAULT_DELAY } : parseDelay(obj.sendDelayMs)
  return { links, reply, sendDelayMs }
}

function parseLink(entry: unknown, index: number): ChatLink {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new ConfigError(`links[${index}] must be an object.`)
  }
  const obj = entry as Record<string, unknown>
  if (typeof obj.chat !== 'string' || obj.chat.trim() === '') {
    throw new ConfigError(`links[${index}].chat must be a non-empty string.`)
  }
  const label = obj.label === undefined ? obj.chat.trim() : obj.label
  if (typeof label !== 'string' || label.trim() === '') {
    throw new ConfigError(`links[${index}].label must be a non-empty string.`)
  }
  const mode = obj.mode === undefined ? 'all' : obj.mode
  if (mode !== 'all' && mode !== 'mentions') {
    throw new ConfigError(`links[${index}].mode must be "all" or "mentions".`)
  }
  const allowRaw = obj.allow === undefined ? [] : obj.allow
  if (!Array.isArray(allowRaw) || allowRaw.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new ConfigError(`links[${index}].allow must be an array of non-empty strings.`)
  }
  const link: ChatLink = {
    chat: obj.chat.trim(),
    label: label.trim(),
    mode,
    allow: allowRaw.map((item) => item.trim()),
  }
  if (obj.reply !== undefined) link.reply = parseReply(obj.reply, `links[${index}].reply`)
  if (obj.policy !== undefined) {
    if (typeof obj.policy !== 'string') {
      throw new ConfigError(`links[${index}].policy must be a string.`)
    }
    const policy = obj.policy.trim()
    if (policy) link.policy = policy.slice(0, 8000)
  }
  return link
}

function parseReply(value: unknown, field = '"reply"'): ReplyMode {
  if (value !== 'ask' && value !== 'auto') {
    throw new ConfigError(`${field} must be "ask" or "auto".`)
  }
  return value
}

/** Per-chat reply wins over the project default. */
export function effectiveReply(projectReply: ReplyMode, link: ChatLink): ReplyMode {
  return link.reply ?? projectReply
}

function parseDelay(value: unknown): SendDelay {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('"sendDelayMs" must be an object with min and max.')
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.min !== 'number' || typeof obj.max !== 'number' || !Number.isFinite(obj.min) || !Number.isFinite(obj.max)) {
    throw new ConfigError('"sendDelayMs.min" and "sendDelayMs.max" must be numbers.')
  }
  if (obj.min < 0 || obj.max < obj.min || obj.max > MAX_DELAY_MS) {
    throw new ConfigError(`"sendDelayMs" must satisfy 0 <= min <= max <= ${MAX_DELAY_MS}.`)
  }
  return { min: Math.floor(obj.min), max: Math.floor(obj.max) }
}

export function loadConfig(cwd: string): ProjectConfig {
  const file = linksPath(cwd)
  if (!fs.existsSync(file)) return emptyConfig()
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ConfigError(`Could not parse ${file}: ${message}`)
  }
  return parseConfig(parsed)
}

export function saveConfig(cwd: string, config: ProjectConfig): string {
  const file = linksPath(cwd)
  const body = JSON.stringify(config, null, 2) + '\n'
  fs.writeFileSync(file, body, { mode: 0o600 })
  return file
}

export function upsertLink(config: ProjectConfig, link: ChatLink): ProjectConfig {
  const index = config.links.findIndex((existing) => existing.chat === link.chat)
  if (index === -1) return { ...config, links: [...config.links, link] }
  const existing = config.links[index]!
  const merged: ChatLink = {
    ...existing,
    chat: link.chat,
    label: link.label,
    mode: link.mode,
    allow: link.allow,
  }
  if (link.reply !== undefined) merged.reply = link.reply
  if (link.policy !== undefined) merged.policy = link.policy
  const links = config.links.slice()
  links[index] = merged
  return { ...config, links }
}

export function removeLink(config: ProjectConfig, chat: string): ProjectConfig {
  return { ...config, links: config.links.filter((link) => link.chat !== chat) }
}