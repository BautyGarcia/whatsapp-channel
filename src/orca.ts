import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ensureHome } from './paths.js'
import { launchctl, launchDomain } from './remote.js'

const execFileAsync = promisify(execFile)

export const ORCA_BRIDGE_LABEL = 'com.whatsapp-channel.orca-bridge'
export const DEFAULT_MACOS_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'

export type OrcaProjectBinding = {
  cwd: string
  sessionId: string
  label?: string
  linkedAt: string
}

export type OrcaConfig = {
  version: 1
  orcaBin?: string
  projects: OrcaProjectBinding[]
}

export type OrcaSessionInfo = {
  id: string
  raw: Record<string, unknown>
  agent?: string
  kind?: string
  state?: string
  cwd?: string
  title?: string
  worktree?: string
}

export type OrcaStatusResult = {
  ok: boolean
  appRunning?: boolean
  runtimeState?: string
  runtimeReachable?: boolean
  appVersion?: string
  error?: string
}

export type OrcaSendResult = {
  ok: boolean
  requestId?: string
  raw?: unknown
}

export interface OrcaCli {
  readonly bin: string
  listSessions(): Promise<OrcaSessionInfo[]>
  status(): Promise<OrcaStatusResult>
  send(sessionId: string, text: string, options?: { now?: boolean; retryRequestId?: string }): Promise<OrcaSendResult>
}

export function orcaConfigPath(home: string): string {
  return path.join(home, 'orca.json')
}

export function orcaDeliveredPath(home: string): string {
  return path.join(home, 'orca-delivered.json')
}

export function orcaLaunchAgentPath(home = os.homedir()): string {
  return path.join(home, 'Library', 'LaunchAgents', `${ORCA_BRIDGE_LABEL}.plist`)
}

/**
 * Normalize an Orca session ID to the `orca_session_id:<id>` selector form
 * expected by `orca agent send`.
 */
export function normalizeOrcaSessionId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Orca session ID cannot be empty.')
  const id = trimmed.startsWith('orca_session_id:') ? trimmed.slice('orca_session_id:'.length).trim() : trimmed
  if (!id || /\s/.test(id)) {
    throw new Error(
      `Invalid Orca session ID "${raw}". Copy it from Orca with "Copy Orca Session ID" or run "whatsapp-channel orca sessions".`,
    )
  }
  return `orca_session_id:${id}`
}

/**
 * Locate the `orca` CLI binary. On macOS, Orca bundles it inside Orca.app and
 * does not always symlink it onto PATH.
 */
export function resolveOrcaBin(override?: string): string | null {
  const candidates: string[] = []
  if (override && override.trim()) candidates.push(override.trim())
  if (process.env.ORCA_BIN && process.env.ORCA_BIN.trim()) candidates.push(process.env.ORCA_BIN.trim())

  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    candidates.push(path.join(dir, 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push(DEFAULT_MACOS_ORCA_BIN)
  }
  const home = os.homedir()
  candidates.push(path.join(home, '.local', 'bin', 'orca'), '/opt/homebrew/bin/orca', '/usr/local/bin/orca')

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

export function readOrcaConfig(home: string): OrcaConfig {
  const file = orcaConfigPath(home)
  if (!fs.existsSync(file)) return { version: 1, projects: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object') return { version: 1, projects: [] }
  const record = parsed as Record<string, unknown>
  const projects: OrcaProjectBinding[] = Array.isArray(record.projects)
    ? record.projects
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          cwd: path.resolve(String(item.cwd ?? '')),
          sessionId: String(item.sessionId ?? ''),
          label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined,
          linkedAt: typeof item.linkedAt === 'string' ? item.linkedAt : new Date().toISOString(),
        }))
        .filter((item) => Boolean(item.cwd && item.sessionId))
    : []
  return {
    version: 1,
    orcaBin: typeof record.orcaBin === 'string' && record.orcaBin.trim() ? record.orcaBin.trim() : undefined,
    projects,
  }
}

export function writeOrcaConfig(home: string, config: OrcaConfig): string {
  ensureHome(home)
  const file = orcaConfigPath(home)
  const tmp = `${file}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  return file
}

export function linkOrcaProject(
  home: string,
  cwd: string,
  rawSessionId: string,
  options: { label?: string; orcaBin?: string } = {},
): OrcaProjectBinding {
  const resolved = path.resolve(cwd)
  const sessionId = normalizeOrcaSessionId(rawSessionId)
  const config = readOrcaConfig(home)
  if (options.orcaBin) config.orcaBin = options.orcaBin
  const binding: OrcaProjectBinding = {
    cwd: resolved,
    sessionId,
    label: options.label?.trim() || path.basename(resolved),
    linkedAt: new Date().toISOString(),
  }
  config.projects = config.projects.filter((item) => path.resolve(item.cwd) !== resolved)
  config.projects.push(binding)
  writeOrcaConfig(home, config)
  return binding
}

export function unlinkOrcaProject(home: string, cwd: string): boolean {
  const resolved = path.resolve(cwd)
  const config = readOrcaConfig(home)
  const before = config.projects.length
  config.projects = config.projects.filter((item) => path.resolve(item.cwd) !== resolved)
  if (config.projects.length === before) return false
  writeOrcaConfig(home, config)
  return true
}

/**
 * Persistent deduplication store for messages delivered to Orca, so restarts
 * and socket reconnects never deliver the same WhatsApp message twice.
 */
export class DeliveredStore {
  private readonly file: string
  private entries: Record<string, number> = {}
  private readonly maxEntries: number

  constructor(home: string, maxEntries = 5_000) {
    this.file = orcaDeliveredPath(home)
    this.maxEntries = maxEntries
    this.load()
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        const delivered =
          record.delivered && typeof record.delivered === 'object' ? (record.delivered as Record<string, unknown>) : record
        for (const [key, value] of Object.entries(delivered)) {
          if (typeof value === 'number' && Number.isFinite(value)) this.entries[key] = value
        }
      }
    } catch {
      this.entries = {}
    }
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.entries, key)
  }

  mark(key: string, now = Date.now()): void {
    this.entries[key] = now
    this.prune()
    this.save()
  }

  private prune(): void {
    const keys = Object.keys(this.entries)
    if (keys.length <= this.maxEntries) return
    keys.sort((a, b) => (this.entries[a] ?? 0) - (this.entries[b] ?? 0))
    const drop = keys.length - this.maxEntries
    for (let i = 0; i < drop; i += 1) {
      delete this.entries[keys[i]!]
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp.${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, delivered: this.entries }, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }
}

export function createOrcaCli(bin: string, options: { timeoutMs?: number } = {}): OrcaCli {
  const timeoutMs = options.timeoutMs ?? 20_000

  async function runJson(args: string[]): Promise<Record<string, unknown>> {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
      })
      const text = stdout.trim()
      if (!text) {
        throw new Error(`orca ${args.slice(0, 2).join(' ')} returned empty output${stderr.trim() ? `: ${stderr.trim()}` : ''}`)
      }
      return parseJsonEnvelope(text)
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
      if (err.stdout && err.stdout.trim()) {
        try {
          const parsed = parseJsonEnvelope(err.stdout.trim())
          const msg = extractOrcaError(parsed)
          if (msg) throw new Error(msg)
        } catch (inner) {
          if (inner instanceof Error && inner.message && !inner.message.startsWith('Unexpected token')) throw inner
        }
      }
      const detail = (err.stderr ?? '').trim() || err.message || String(error)
      throw new Error(`orca ${args.slice(0, 2).join(' ')} failed: ${detail}`)
    }
  }

  return {
    bin,
    async listSessions(): Promise<OrcaSessionInfo[]> {
      const envelope = await runJson(['agent', 'list', '--json'])
      if (envelope.ok === false) throw new Error(extractOrcaError(envelope) ?? 'orca agent list failed')
      const result = (envelope.result ?? envelope) as Record<string, unknown>
      const rawAgents = Array.isArray(result.agents) ? result.agents : []
      return rawAgents
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => parseAgentItem(item))
        .filter((item): item is OrcaSessionInfo => item !== null)
    },

    async status(): Promise<OrcaStatusResult> {
      try {
        const envelope = await runJson(['status', '--json'])
        if (envelope.ok === false) {
          return { ok: false, error: extractOrcaError(envelope) ?? 'orca status returned ok=false' }
        }
        const result = (envelope.result ?? {}) as Record<string, unknown>
        const app = (result.app ?? {}) as Record<string, unknown>
        const runtime = (result.runtime ?? {}) as Record<string, unknown>
        return {
          ok: true,
          appRunning: typeof app.running === 'boolean' ? app.running : undefined,
          runtimeState: typeof runtime.state === 'string' ? runtime.state : undefined,
          runtimeReachable: typeof runtime.reachable === 'boolean' ? runtime.reachable : undefined,
          appVersion: typeof runtime.appVersion === 'string' ? runtime.appVersion : undefined,
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },

    async send(sessionId: string, text: string, sendOpts = {}): Promise<OrcaSendResult> {
      const normalized = normalizeOrcaSessionId(sessionId)
      const args = ['agent', 'send', '--id', normalized, '--text', text]
      if (sendOpts.now) args.push('--now')
      if (sendOpts.retryRequestId) args.push('--retry-request', sendOpts.retryRequestId)
      args.push('--json')
      const envelope = await runJson(args)
      if (envelope.ok === false) {
        throw new Error(extractOrcaError(envelope) ?? 'orca agent send returned ok=false')
      }
      const result = (envelope.result ?? {}) as Record<string, unknown>
      const requestId =
        typeof result.requestId === 'string'
          ? result.requestId
          : typeof result.request_id === 'string'
            ? result.request_id
            : typeof envelope.id === 'string'
              ? envelope.id
              : undefined
      return { ok: true, requestId, raw: envelope }
    },
  }
}

export function orcaCliVersion(bin: string): string | null {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 })
  if (res.status !== 0) return null
  return (res.stdout ?? '').trim() || null
}

function parseJsonEnvelope(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    }
  }
  throw new Error(`Expected JSON object from orca CLI, got: ${text.slice(0, 160)}`)
}

function extractOrcaError(envelope: Record<string, unknown>): string | null {
  if (typeof envelope.error === 'string' && envelope.error.trim()) return envelope.error.trim()
  if (envelope.error && typeof envelope.error === 'object') {
    const errObj = envelope.error as Record<string, unknown>
    if (typeof errObj.message === 'string' && errObj.message.trim()) return errObj.message.trim()
    return JSON.stringify(errObj)
  }
  if (typeof envelope.message === 'string' && envelope.message.trim()) return envelope.message.trim()
  return null
}

function parseAgentItem(item: Record<string, unknown>): OrcaSessionInfo | null {
  const rawId =
    firstString(item, ['orcaSessionId', 'orca_session_id', 'sessionId', 'id']) ??
    firstString((item.session ?? {}) as Record<string, unknown>, ['orcaSessionId', 'id'])
  if (!rawId) return null
  const worktreeObj = (item.worktree && typeof item.worktree === 'object' ? item.worktree : {}) as Record<string, unknown>
  return {
    id: rawId.startsWith('orca_session_id:') ? rawId : `orca_session_id:${rawId}`,
    raw: item,
    agent: firstString(item, ['agent', 'provider', 'cli', 'agentType']),
    kind: firstString(item, ['kind', 'surface', 'mode', 'type']),
    state: firstString(item, ['state', 'status']),
    cwd: firstString(item, ['cwd', 'worktreePath', 'path']) ?? firstString(worktreeObj, ['path', 'cwd']),
    title: firstString(item, ['title', 'name', 'label']),
    worktree: firstString(worktreeObj, ['name', 'branch', 'displayName']) ?? firstString(item, ['branch', 'worktreeName']),
  }
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * macOS LaunchAgent plist for the Orca bridge. Resolves absolute paths to node,
 * cli.js, and the orca binary because launchd starts with a minimal PATH.
 */
export function orcaLaunchAgentPlist(options: {
  nodePath: string
  cliPath: string
  home: string
  orcaBin: string
  logFile: string
}): string {
  const args = [options.nodePath, options.cliPath, 'orca', 'bridge']
  const program = args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')
  const pathParts = Array.from(
    new Set([
      path.dirname(options.nodePath),
      path.dirname(options.orcaBin),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ]),
  ).join(':')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ORCA_BRIDGE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WHATSAPP_CHANNEL_HOME</key>
    <string>${xml(options.home)}</string>
    <key>ORCA_BIN</key>
    <string>${xml(options.orcaBin)}</string>
    <key>PATH</key>
    <string>${xml(pathParts)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(options.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(options.logFile)}</string>
</dict>
</plist>
`
}

export function orcaBridgeAgentState(): { loaded: boolean; state?: string; pid?: number; lastExit?: string } {
  const result = launchctl(['print', `${launchDomain()}/${ORCA_BRIDGE_LABEL}`])
  if (result.code !== 0) return { loaded: false }
  const state = /\n\s*state = ([^\n]+)/.exec(result.out)?.[1]?.trim()
  const pid = Number(/\n\s*pid = (\d+)/.exec(result.out)?.[1] ?? NaN)
  const lastExit = /\n\s*last exit code = ([^\n]+)/.exec(result.out)?.[1]?.trim()
  return { loaded: true, state, pid: Number.isFinite(pid) ? pid : undefined, lastExit }
}
