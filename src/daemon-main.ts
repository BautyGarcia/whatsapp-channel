import fs from 'node:fs'
import { BaileysTransport } from './baileys-transport.js'
import { Daemon } from './daemon.js'
import { MockTransport } from './mock-transport.js'
import { authDir, ensureHome, homeDir, logPath, mediaDir, pidPath } from './paths.js'

const args = process.argv.slice(2)
const home = readFlag(args, '--home') ?? homeDir()
const mock = args.includes('--mock') || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock'
const foreground = args.includes('--foreground')

ensureHome(home)
const logStream = fs.createWriteStream(logPath(home), { flags: 'a' })
const log = (line: string) => {
  const text = `${new Date().toISOString()} ${line}`
  logStream.write(text + '\n')
  if (foreground) console.error(text)
}

if (alreadyRunning(home)) {
  log('daemon already running')
  process.exit(0)
}

fs.writeFileSync(pidPath(home), String(process.pid), { mode: 0o600 })

const transport = mock
  ? new MockTransport(mediaDir(home))
  : new BaileysTransport({
      authDirectory: authDir(home),
      mediaDirectory: mediaDir(home),
      printQr: foreground,
      log,
    })

const daemon = new Daemon({ home, transport, log })

const shutdown = async () => {
  log('stopping')
  await daemon.close()
  try {
    fs.unlinkSync(pidPath(home))
  } catch {
    // already removed
  }
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

await daemon.start()
log(`daemon started pid=${process.pid} transport=${transport.mode}`)

function readFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  return argv[index + 1]
}

function alreadyRunning(dir: string): boolean {
  const file = pidPath(dir)
  if (!fs.existsSync(file)) return false
  const pid = Number(fs.readFileSync(file, 'utf8'))
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return pid !== process.pid
  } catch {
    return false
  }
}