import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LINKS_FILENAME = '.whatsapp-links.json'

/** User-level state directory. Override with WHATSAPP_CHANNEL_HOME in tests. */
export function homeDir(): string {
  const fromEnv = process.env.WHATSAPP_CHANNEL_HOME
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv)
  return path.join(os.homedir(), '.claude-whatsapp')
}

export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(home, 0o700)
  } catch {
    // Windows and some mounts ignore chmod.
  }
  fs.mkdirSync(path.join(home, 'auth'), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(home, 'media'), { recursive: true, mode: 0o700 })
}

export function projectId(cwd: string): string {
  const resolved = path.resolve(cwd)
  return createHash('sha256').update(resolved).digest('hex').slice(0, 16)
}

export function linksPath(cwd: string): string {
  return path.join(path.resolve(cwd), LINKS_FILENAME)
}

export type RegisteredProject = { id: string; cwd: string }

export function readProjectRegistry(home: string): RegisteredProject[] {
  const file = path.join(home, 'projects.json')
  if (!fs.existsSync(file)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { projects?: RegisteredProject[] }
    if (!Array.isArray(parsed.projects)) return []
    return parsed.projects.filter((p) => p && typeof p.cwd === 'string' && typeof p.id === 'string')
  } catch {
    return []
  }
}

/** Remember a project directory so the daemon can route while no session is attached. */
export function rememberProject(home: string, cwd: string): RegisteredProject {
  ensureHome(home)
  const resolved = path.resolve(cwd)
  const entry: RegisteredProject = { id: projectId(resolved), cwd: resolved }
  const existing = readProjectRegistry(home).filter((p) => p.id !== entry.id)
  const projects = [...existing, entry]
  const file = path.join(home, 'projects.json')
  fs.writeFileSync(file, JSON.stringify({ projects }, null, 2) + '\n', { mode: 0o600 })
  return entry
}

export function tokenPath(home: string): string {
  return path.join(home, 'token')
}

export function ensureToken(home: string): string {
  ensureHome(home)
  const file = tokenPath(home)
  if (fs.existsSync(file)) {
    const token = fs.readFileSync(file, 'utf8').trim()
    if (token) return token
  }
  const token = randomBytes(32).toString('hex')
  fs.writeFileSync(file, token + '\n', { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // ignore
  }
  return token
}

export function tokensMatch(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

/**
 * Unix socket path. Very long temp directories overflow the sun_path limit,
 * so fall back to a short path under the system temp dir.
 */
export function daemonSocketPath(home: string): string {
  if (process.platform === 'win32') {
    const id = createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\whatsapp-channel-${id}`
  }
  const preferred = path.join(home, 'daemon.sock')
  if (Buffer.byteLength(preferred) <= 100) return preferred
  const id = createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 12)
  return path.join(os.tmpdir(), `wa-${id}.sock`)
}

export function pidPath(home: string): string {
  return path.join(home, 'daemon.pid')
}

export function logPath(home: string): string {
  return path.join(home, 'daemon.log')
}

export function dbPath(home: string): string {
  return path.join(home, 'messages.sqlite')
}

export function authDir(home: string): string {
  return path.join(home, 'auth')
}

export function mediaDir(home: string): string {
  return path.join(home, 'media')
}