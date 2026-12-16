import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import type { LogFields, Logger } from './log.js'

export function packageVersion(): string {
  try {
    const file = fileURLToPath(new URL('../package.json', import.meta.url))
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string }).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Command line of a process, for "who started me". Best effort, never throws. */
export function processCommand(pid: number): string | null {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return null
  try {
    const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 1000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const text = out.trim().replace(/\s+/g, ' ')
    return text ? text.slice(0, 240) : null
  } catch {
    return null
  }
}

export function processFacts(): LogFields {
  return {
    ppid: process.ppid,
    parentCommand: processCommand(process.ppid),
    version: packageVersion(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    argv: process.argv.slice(1).map((item) => item.slice(0, 160)),
    cwd: process.cwd(),
    machineUptimeSec: Math.round(os.uptime()),
    machineBootedAt: new Date(Date.now() - os.uptime() * 1000).toISOString(),
    debugEnv: process.env.WHATSAPP_CHANNEL_DEBUG ?? '(unset=debug)',
    spawnedBy: process.env.WHATSAPP_CHANNEL_SPAWNED_BY ?? null,
  }
}

/**
 * Crash and exit traces. These do not change how the process ends: they only
 * observe. Exceptions that nobody caught are reported by uncaughtExceptionMonitor
 * and then Node still terminates as it always did.
 */
export function installProcessDiagnostics(logger: Logger): void {
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    logger.error('uncaught_exception', { origin, error })
  })
  process.on('warning', (warning) => {
    logger.warn('node_warning', { name: warning.name, message: warning.message })
  })
  process.on('beforeExit', (code) => {
    logger.info('before_exit', { code })
  })
  process.on('exit', (code) => {
    logger.info('exit', { code, exitCode: process.exitCode ?? null, uptimeSec: Math.round(process.uptime()) })
  })
}

/**
 * Log a terminating signal, then re-raise it so the process ends exactly as it
 * would have without us. For processes with no graceful shutdown of their own.
 */
export function logSignalsAndPassThrough(logger: Logger, signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP']): void {
  for (const signal of signals) {
    try {
      process.once(signal, () => {
        logger.warn('signal', { signal })
        process.kill(process.pid, signal)
      })
    } catch {
      // unsupported signal on this platform
    }
  }
}

export type ClockWatchOptions = {
  /** How often the loop checks for lag and sleep. */
  tickMs?: number
  /** How often a heartbeat record is written. */
  heartbeatMs?: number
  snapshot?: () => LogFields
}

/**
 * Heartbeat plus sleep/stall detection.
 * The monotonic clock stops while the computer sleeps and the wall clock does
 * not, so (wall delta - monotonic delta) is the time spent asleep. A tick that
 * is late while both clocks agree is the event loop being blocked instead.
 */
export function startClockWatch(logger: Logger, options: ClockWatchOptions = {}): { stop: () => void } {
  const tickMs = options.tickMs ?? 5_000
  const heartbeatMs = options.heartbeatMs ?? 60_000
  let lastWall = Date.now()
  let lastMono = performance.now()
  let lastBeatWall = lastWall
  let lagMax = 0
  const startedWall = lastWall

  const tick = (): void => {
    const wall = Date.now()
    const mono = performance.now()
    const wallDelta = wall - lastWall
    const monoDelta = mono - lastMono
    lastWall = wall
    lastMono = mono
    const sleptMs = wallDelta - monoDelta
    const lagMs = Math.max(0, monoDelta - tickMs)
    lagMax = Math.max(lagMax, lagMs)
    if (sleptMs > 10_000) {
      logger.warn('possible_sleep', {
        sleptSec: Math.round(sleptMs / 1000),
        wallGapSec: Math.round(wallDelta / 1000),
        monotonicGapSec: Math.round(monoDelta / 1000),
        note: 'wall clock advanced more than the monotonic clock: the computer was asleep or the process was suspended',
        ...(options.snapshot?.() ?? {}),
      })
    } else if (wallDelta > tickMs * 3) {
      logger.warn('clock_jump', { wallGapSec: Math.round(wallDelta / 1000), monotonicGapSec: Math.round(monoDelta / 1000) })
    } else if (lagMs > 1_000) {
      logger.warn('event_loop_lag', { lagMs: Math.round(lagMs) })
    }
    if (wall - lastBeatWall >= heartbeatMs - tickMs / 2) {
      const gapSec = Math.round((wall - lastBeatWall) / 1000)
      logger.info('heartbeat', {
        uptimeSec: Math.round((wall - startedWall) / 1000),
        sinceLastHeartbeatSec: gapSec,
        lagMaxMs: Math.round(lagMax),
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
        ...(options.snapshot?.() ?? {}),
      })
      if (wall - lastBeatWall > heartbeatMs * 2.5) {
        logger.warn('heartbeat_gap', { gapSec, expectedSec: Math.round(heartbeatMs / 1000) })
      }
      lastBeatWall = wall
      lagMax = 0
    }
  }
  const timer = setInterval(tick, tickMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

export function baseName(cwd: string): string {
  return path.basename(path.resolve(cwd)) || cwd
}

const SESSION_NOISE = /^(Closing session|Opening session|Removing old closed session|Migrating session|Session already (closed|open))/
const SIGNAL_WARN = /^(Failed to decrypt|Session error|Decrypted message with closed|WARNING: Expected pubkey|V1 session|Closing open session)/

function sessionSummary(value: unknown): Record<string, unknown> | undefined {
  const info = (value as { indexInfo?: { created?: unknown; used?: unknown; closed?: unknown } } | null | undefined)?.indexInfo
  if (!info || typeof info !== 'object') return undefined
  const num = (item: unknown) => (typeof item === 'number' ? item : undefined)
  return { created: num(info.created), used: num(info.used), closed: num(info.closed) }
}

/**
 * libsignal prints whole session objects (including private key buffers) with
 * console.info("Closing session:", session). Replace those with a one-line,
 * key-free log event, and mirror other console output into the log. Only for the
 * daemon: the MCP's stdout is the protocol stream and must stay untouched.
 */
export function installConsoleCapture(logger: Logger): void {
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  for (const method of methods) {
    const original = console[method].bind(console) as (...args: unknown[]) => void
    console[method] = (...args: unknown[]): void => {
      try {
        const first = typeof args[0] === 'string' ? args[0] : ''
        if (SESSION_NOISE.test(first)) {
          logger.info('libsignal_session', { message: first.replace(/:\s*$/, ''), session: sessionSummary(args[1]) })
          return
        }
        const detail = args.slice(1).map((item) => (typeof item === 'string' ? item.slice(0, 200) : item instanceof Error ? item : '[object]'))
        if (SIGNAL_WARN.test(first)) logger.warn('libsignal', { method, message: first.slice(0, 200), detail })
        else logger.debug('console', { method, text: args.map((item) => (typeof item === 'string' ? item.slice(0, 200) : '[object]')).join(' ').slice(0, 300) })
      } catch {
        // never break the original call
      }
      original(...args)
    }
  }
}
