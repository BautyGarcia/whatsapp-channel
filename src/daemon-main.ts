import fs from 'node:fs'
import { BaileysTransport } from './baileys-transport.js'
import { Daemon } from './daemon.js'
import { installConsoleCapture, installProcessDiagnostics, processFacts } from './diagnostics.js'
import { createLogger, readLastRecord } from './log.js'
import { MockTransport } from './mock-transport.js'
import { authDir, ensureHome, homeDir, logPath, mediaDir, pidPath, remoteConfig } from './paths.js'

const args = process.argv.slice(2)
const home = readFlag(args, '--home') ?? homeDir()
const mock = args.includes('--mock') || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock'
const foreground = args.includes('--foreground')

ensureHome(home)
{
  let remote: ReturnType<typeof remoteConfig> = null
  try {
    remote = remoteConfig(home)
  } catch {
    remote = null
  }
  if (remote && !args.includes('--force-local')) {
    console.error(`[whatsapp-channel] remote mode is configured (${remote.socket}); refusing to start a local daemon. Use --force-local to override.`)
    createLogger({ home, component: 'daemon', file: 'daemon-spawn' }).error('daemon_refused_remote_mode', { socket: remote.socket, host: remote.host ?? null, ...processFacts() })
    process.exit(3)
  }
}
const logStream = fs.createWriteStream(logPath(home), { flags: 'a' })
const log = (line: string) => {
  const text = `${new Date().toISOString()} ${line}`
  logStream.write(text + '\n')
  if (foreground) console.error(text)
}

if (alreadyRunning(home)) {
  log('daemon already running')
  createLogger({ home, component: 'daemon', file: 'daemon-spawn' }).info('spawn_skipped_already_running', {
    existingPid: readPid(home),
    ...processFacts(),
  })
  process.exit(0)
}

// Structured diagnostics (logs/daemon-YYYY-MM-DD.jsonl). The plain daemon.log keeps working as before.
const logger = createLogger({ home, component: 'daemon', file: 'daemon' })
const previous = readLastRecord(home, 'daemon')
const stalePid = readPid(home)
installProcessDiagnostics(logger)
installConsoleCapture(logger)
logger.info('daemon_start', {
  home,
  mock,
  foreground,
  logFile: logger.filePath(),
  stalePidfile: stalePid && stalePid !== process.pid ? stalePid : null,
  ...processFacts(),
})
if (previous) {
  const event = String(previous.event ?? '')
  const clean = event === 'exit' || event === 'daemon_close'
  logger.info('previous_run', {
    lastEvent: event,
    lastTs: previous.ts,
    lastArt: previous.art,
    lastPid: previous.pid,
    endedCleanly: clean,
    note: clean
      ? 'previous daemon logged a clean exit'
      : 'previous daemon left no exit record: it was killed (SIGKILL), the computer lost power or slept hard, or it was an older build without this logging',
  })
}

fs.writeFileSync(pidPath(home), String(process.pid), { mode: 0o600 })

const transport = mock
  ? new MockTransport(mediaDir(home))
  : new BaileysTransport({
      authDirectory: authDir(home),
      mediaDirectory: mediaDir(home),
      printQr: foreground,
      log,
      logger,
    })

const daemon = new Daemon({ home, transport, log, logger })

let stopping = false
const shutdown = async (reason: string) => {
  if (stopping) return
  stopping = true
  log(`stopping (${reason})`)
  logger.warn('shutdown', { reason })
  await daemon.close(reason)
  try {
    fs.unlinkSync(pidPath(home))
  } catch {
    // already removed
  }
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGHUP', () => void shutdown('SIGHUP'))

await daemon.start()
log(`daemon started pid=${process.pid} transport=${transport.mode}`)
logger.info('daemon_started', { transport: transport.mode })

function readFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  return argv[index + 1]
}

function readPid(dir: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidPath(dir), 'utf8'))
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function alreadyRunning(dir: string): boolean {
  const pid = readPid(dir)
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return pid !== process.pid
  } catch {
    return false
  }
}
