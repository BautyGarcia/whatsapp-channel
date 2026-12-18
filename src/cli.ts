#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { fileURLToPath } from 'node:url'
import { BaileysTransport } from './baileys-transport.js'
import { connectOrStart, DaemonClient, spawnDaemon } from './client.js'
import { presentChats } from './chat-directory.js'
import { loadDesktopNames } from './desktop-names.js'
import { LidIndex, readSelfProfile } from './lid-map.js'
import { spawn, spawnSync } from 'node:child_process'
import { loadConfig, removeLink, saveConfig, upsertLink, type ChatLink, type LinkMode, type ReplyMode } from './config.js'
import { formatGroupedChats, numberedChats, selectChat, chatTitle } from './selector.js'
import { runDemo } from './demo.js'
import { authDir, clientSocketPath, ensureHome, homeDir, mediaDir, pidPath, readChannelFileConfig, readProjectRegistry, rememberProject, remoteConfig, writeChannelFileConfig } from './paths.js'
import { exportProjectConfigs, launchAgentPath, launchAgentPlist, launchDomain, launchctl, systemdUserUnit, systemdUserUnitPath, systemctlUser, TUNNEL_LABEL, TUNNEL_UNIT, tunnelAgentState, tunnelArgs, tunnelUnitState } from './remote.js'
import type { ProjectConfig } from './config.js'
import type { LogEntry } from './logs-view.js'
import { runMeeting } from './meeting/command.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createChannelServer } from './mcp.js'
import { runOrcaCommand } from './orca-command.js'
import { runDoctor } from './doctor.js'
import { createLogger, logsDir, type LogLevel } from './log.js'
import { filesSince, formatEntry, listLogFiles, matches, parseLine, parseSince, readEntries, type LogFilter } from './logs-view.js'
import type { ChatRecord } from './types.js'

const args = process.argv.slice(2)
const command = args[0] ?? 'help'

const pendingSyncs: Promise<void>[] = []

try {
  await main(command, args.slice(1))
  await Promise.all(pendingSyncs)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function main(cmd: string, rest: string[]): Promise<void> {
  const home = homeDir()
  if (!['logs', 'help', '--help', '-h', 'plugin-path'].includes(cmd)) {
    createLogger({ home, component: 'cli', file: 'cli' }).info('cli_command', { cmd, args: rest.filter((item) => !item.startsWith('--policy')).slice(0, 8), cwd: process.cwd(), ppid: process.ppid })
  }
  switch (cmd) {
    case 'login':
      await login(home, rest)
      return
    case 'status':
      await status(home, rest)
      return
    case 'daemon':
      await daemonCommand(home, rest)
      return
    case 'link':
      await link(home, rest)
      return
    case 'unlink':
      await unlink(rest)
      return
    case 'reply':
      await replyCommand(rest)
      return
    case 'claude':
      await launchClaude(rest)
      return
    case 'flush':
      await flush(home, rest)
      return
    case 'logs':
      await logsCommand(home, rest)
      return
    case 'remote':
      await remoteCommand(home, rest)
      return
    case 'doctor':
      process.exitCode = await runDoctor(home, flag(rest, '--project') ?? process.cwd())
      return
    case 'meeting':
      await runMeeting(rest, { cwd: process.cwd(), home })
      return
    case 'mcp':
      await runMcp(home, rest)
      return
    case 'orca':
      await runOrcaCommand(home, rest)
      return
    case 'mock-ingest':
      await mockIngest(home, rest)
      return
    case 'demo':
      await demo()
      return
    case 'plugin-path':
      console.log(path.resolve(fileURLToPath(new URL('..', import.meta.url))))
      return
    case 'help':
    case '--help':
    case '-h':
      console.log(helpText())
      return
    default:
      throw new Error(`Unknown command "${cmd}".\n\n${helpText()}`)
  }
}

async function login(home: string, rest: string[]): Promise<void> {
  ensureHome(home)
  refuseInRemoteMode(home, 'login')
  if (daemonAlive(home)) {
    throw new Error('The daemon is already running and holds the WhatsApp socket. Stop it with `whatsapp-channel daemon stop`, then login.')
  }
  const pairing = flag(rest, '--pairing')
  if (pairing && !/^\d{8,15}$/.test(pairing)) {
    throw new Error('--pairing needs digits only, with country code, for example 5491112345678.')
  }
  const transport = new BaileysTransport({
    authDirectory: authDir(home),
    mediaDirectory: mediaDir(home),
    printQr: !pairing,
    pairingPhone: pairing,
    log: (line) => console.error(line),
  })
  let opened = false
  transport.onStatus((status) => {
    if (status.state === 'open') opened = true
    if (status.pairingCode) console.error(`Pairing code: ${status.pairingCode}`)
  })
  const loop = transport.start()
  const deadline = Date.now() + 10 * 60 * 1000
  while (!opened && Date.now() < deadline) {
    await sleep(300)
  }
  await sleep(500)
  await transport.stop()
  await loop.catch(() => {})
  if (!opened) throw new Error('Login timed out before WhatsApp connected. Try again.')
  const summary = readAuth(home)
  console.log(`Logged in${summary?.id ? ` as ${summary.id}` : ''}.`)
  console.log('Keep the daemon running in tmux: whatsapp-channel daemon --foreground')
}

async function status(home: string, rest: string[]): Promise<void> {
  const cwd = flag(rest, '--project') ?? process.cwd()
  const auth = readAuth(home)
  console.log(`home: ${home}`)
  console.log(`auth: ${auth ? (auth.registered ? `registered ${auth.id ?? ''}`.trim() : 'creds present, not registered') : 'not logged in'}`)
  const remote = remoteConfig(home)
  if (remote) {
    console.log(`mode: remote via ${remote.socket}${remote.host ? ` -> ${remote.host}:${remote.remoteSocket ?? '?'}` : ''} (${remote.source})`)
    console.log(`local daemon: ${daemonAlive(home) ? `RUNNING pid ${readPid(home)} (should not be, in remote mode)` : 'not running (expected)'}`)
  } else {
    console.log(`daemon: ${daemonAlive(home) ? `running pid ${readPid(home)}` : 'stopped'}`)
  }
  console.log(`logs: ${logsDir(home)}  (whatsapp-channel logs --help)`)
  try {
    const client = await DaemonClient.connect(home, 400)
    const report = await client.request<{
      transport: string
      connection: { state: string; detail?: string; selfIds?: string[] }
      subscribers: number
      projects: { cwd: string; links: number; pending: number; reply: string }[]
    }>('status')
    if (remote) {
      const ping = await client.request<{ now?: number }>('ping').catch(() => null)
      if (ping?.now) console.log(`remote daemon clock skew: ${Math.round((ping.now - Date.now()) / 1000)}s`)
    }
    console.log(`transport: ${report.transport}`)
    console.log(`connection: ${report.connection.state}${report.connection.detail ? ` (${report.connection.detail})` : ''}`)
    if (report.connection.selfIds?.length) console.log(`self: ${report.connection.selfIds.join(', ')}`)
    console.log(`subscribers: ${report.subscribers}`)
    for (const project of report.projects) {
      console.log(`project ${project.cwd}: ${project.links} link(s), ${project.pending} pending, reply ${project.reply}`)
    }
    client.close()
  } catch {
    console.log(remote ? `connection: remote daemon unreachable at ${remote.socket} (check: whatsapp-channel remote status)` : 'connection: daemon is not accepting clients')
  }
  const file = path.join(cwd, '.whatsapp-links.json')
  if (fs.existsSync(file)) {
    const config = loadConfig(cwd)
    console.log(`this project (${cwd}), reply ${config.reply}:`)
    for (const link of config.links) {
      console.log(`  ${link.label}  ${link.chat}  mode=${link.mode}  allow=${link.allow.join(',') || '(everyone in the chat)'}`)
    }
  } else {
    console.log(`this project has no ${file}`)
  }
}

async function daemonCommand(home: string, rest: string[]): Promise<void> {
  const sub = rest[0]
  refuseInRemoteMode(home, sub === 'stop' ? 'daemon stop' : 'daemon')
  if (sub === 'stop') {
    await stopDaemon(home)
    return
  }
  const foreground = rest.includes('--foreground') || sub === 'foreground'
  const mock = rest.includes('--mock') || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock'
  if (daemonAlive(home)) {
    console.log(`Daemon already running (pid ${readPid(home)}).`)
    return
  }
  if (foreground) {
    const { spawn } = await import('node:child_process')
    const entry = daemonModule()
    const child = spawn(entry.exec, [...entry.args, '--home', home, ...(mock ? ['--mock'] : []), '--foreground'], {
      stdio: 'inherit',
      env: { ...process.env, WHATSAPP_CHANNEL_HOME: home },
    })
    await new Promise((resolve) => child.once('exit', resolve))
    return
  }
  spawnDaemon({ home, mock, foreground: false })
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (daemonAlive(home)) {
      try {
        const client = await DaemonClient.connect(home, 500)
        client.close()
        console.log(`Daemon started (pid ${readPid(home)}). Logs: ${path.join(home, 'daemon.log')}`)
        return
      } catch {
        // pid file can appear before the socket listens
      }
    }
    await sleep(200)
  }
  throw new Error(`Daemon did not come up. See ${path.join(home, 'daemon.log')}`)
}

async function logsCommand(home: string, rest: string[]): Promise<void> {
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(logsHelp())
    return
  }
  if (rest.includes('--list')) {
    const files = listLogFiles(home)
    if (files.length === 0) console.log(`No log files in ${logsDir(home)} yet.`)
    for (const file of files) console.log(`${String(Math.round(fs.statSync(file).size / 1024)).padStart(7)} KB  ${file}`)
    return
  }
  const follow = rest.includes('--follow') || rest.includes('-f')
  const raw = rest.includes('--raw')
  const split = (value: string | undefined) => (value ? value.split(',').map((item) => item.trim()).filter(Boolean) : undefined)
  const level = flag(rest, '--level')
  if (level && !['debug', 'info', 'warn', 'error'].includes(level)) throw new Error('--level must be debug, info, warn or error.')
  const sinceText = flag(rest, '--since') ?? (follow ? '5m' : '1h')
  const filter: LogFilter = {
    sinceMs: parseSince(sinceText),
    components: split(flag(rest, '--component')),
    events: split(flag(rest, '--event')),
    minLevel: level as LogLevel | undefined,
    grep: flag(rest, '--grep'),
    project: flag(rest, '--project'),
  }
  const lines = Number(flag(rest, '--lines') ?? (follow ? 60 : 400))
  const color = Boolean(process.stdout.isTTY) && !raw
  const show = (entry: Parameters<typeof formatEntry>[0], original?: string) =>
    console.log(raw ? (original ?? JSON.stringify(entry)) : formatEntry(entry, { color }))
  const remote = remoteConfig(home)
  const remoteSeen = new Set<string>()
  const keyOf = (entry: LogEntry) => `${entry.ts}|${entry.pid}|${entry.event}|${entry.component}`
  const fetchRemote = async (sinceMs: number | undefined): Promise<LogEntry[]> => {
    if (!remote) return []
    try {
      const client = await DaemonClient.connect(home, 1_500)
      const result = await client.request<{ entries: LogEntry[] }>('logs_tail', { ...filter, sinceMs, lines: 5_000 })
      client.close()
      return result.entries.filter((entry) => {
        const key = keyOf(entry)
        if (remoteSeen.has(key)) return false
        remoteSeen.add(key)
        return true
      })
    } catch (error) {
      console.error(`(remote daemon logs unavailable: ${error instanceof Error ? error.message : String(error)})`)
      return []
    }
  }
  const local = readEntries(home, filter)
  const remoteEntries = await fetchRemote(filter.sinceMs)
  if (remote) console.error(`(remote mode: ${remoteEntries.length} daemon line(s) from ${remote.host ?? remote.socket} merged with local MCP/CLI logs)`)
  const initial = [...local, ...remoteEntries].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  const shown = Number.isFinite(lines) && lines > 0 ? initial.slice(-lines) : initial
  for (const entry of shown) show(entry)
  if (!follow) {
    if (initial.length > shown.length) console.error(`(showing the last ${shown.length} of ${initial.length} matching lines; use --lines N or --since to change)`)
    if (shown.length === 0) console.error(`No log lines match (${sinceText}). Files: whatsapp-channel logs --list`)
    return
  }
  const offsets = new Map<string, number>()
  const partial = new Map<string, string>()
  for (const file of filesSince(listLogFiles(home), filter.sinceMs)) offsets.set(file, fs.statSync(file).size)
  console.error(`-- following ${logsDir(home)} (Ctrl+C to stop) --`)
  let lastRemoteMs = Date.now()
  let tick = 0
  for (;;) {
    await sleep(1000)
    tick += 1
    if (remote && tick % 2 === 0) {
      const since = lastRemoteMs - 5_000
      lastRemoteMs = Date.now()
      for (const entry of await fetchRemote(since)) show(entry)
    }
    for (const file of filesSince(listLogFiles(home), Date.now() - 24 * 60 * 60 * 1000)) {
      let size = 0
      try {
        size = fs.statSync(file).size
      } catch {
        continue
      }
      const from = offsets.get(file) ?? 0
      if (size <= from) continue
      const fd = fs.openSync(file, 'r')
      let chunk = ''
      try {
        const buffer = Buffer.alloc(size - from)
        fs.readSync(fd, buffer, 0, buffer.length, from)
        chunk = buffer.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
      offsets.set(file, size)
      const text = (partial.get(file) ?? '') + chunk
      const pieces = text.split('\n')
      partial.set(file, pieces.pop() ?? '')
      for (const piece of pieces) {
        const entry = parseLine(piece)
        if (entry && matches(entry, { ...filter, sinceMs: undefined }, path.basename(file))) show(entry, piece)
      }
    }
  }
}

function logsHelp(): string {
  return `whatsapp-channel logs [options]

Reads the diagnostic logs in ${'~/.claude-whatsapp/logs/'} (JSON lines, one file per day and process).

  --follow, -f        keep printing new lines (starts from --since, default 5m)
  --since <dur>       30m, 2h, 1d ... (default 1h)
  --component <list>  daemon,transport,mcp,hook,cli,orca  (comma separated)
  --event <list>      only these events, e.g. history_not_pushed,possible_sleep
  --level <lvl>       debug|info|warn|error, minimum level (try --level warn)
  --project <name>    only MCP/hook lines of that project folder
  --grep <text>       only lines containing this text (message id, chat jid ...)
  --lines <n>         show the last n lines (default 400, 60 with --follow)
  --raw               print the raw JSON lines
  --list              list the log files and their sizes

Verbosity of the writers: WHATSAPP_CHANNEL_DEBUG=1 (default, everything), info, or 0 (warnings and errors only).`
}

async function stopDaemon(home: string): Promise<void> {
  try {
    const client = await DaemonClient.connect(home, 500)
    await client.request('shutdown')
    client.close()
  } catch {
    const pid = readPid(home)
    if (pid && daemonAlive(home)) {
      process.kill(pid, 'SIGTERM')
    }
  }
  await sleep(200)
  try {
    fs.unlinkSync(pidPath(home))
  } catch {
    // already gone
  }
  console.log('Daemon stopped.')
}

async function link(home: string, rest: string[]): Promise<void> {
  const cwd = flag(rest, '--project') ?? process.cwd()
  rememberProject(home, cwd)
  const chat = flag(rest, '--chat')
  if (chat) {
    const label = flag(rest, '--label') ?? chat
    const mode = parseMode(flag(rest, '--mode'))
    const allow = parseAllow(rest)
    const next = upsertLink(loadConfig(cwd), { chat, label, mode, allow })
    const file = saveLinks(cwd, next)
    console.log(`Linked ${label} (${chat}) in ${file}`)
    return
  }
  const query = positionalArgs(rest).join(' ').trim()
  const client = await connectOrStart({
    home,
    mock: rest.includes('--mock') || process.env.WHATSAPP_CHANNEL_TRANSPORT === 'mock',
    timeoutMs: 8_000,
  })
  const remote = await client.request<ChatRecord[]>('list_recent_chats', { limit: 1000 })
  client.close()
  const index = new LidIndex(authDir(home))
  const chats = applyLinkedLabels(
    presentChats(remote, index, readSelfProfile(authDir(home)), 1000, undefined, loadDesktopNames()),
    home,
    index,
  )
  if (chats.length === 0) {
    throw new Error('No chats yet. Log in, keep the daemon running, and wait until a chat or group is seen. Or pass --chat <jid> --label <name>.')
  }
  let chosen: ChatRecord | null = null
  if (input.isTTY && output.isTTY) {
    chosen = await selectChat(chats, query)
    if (!chosen) {
      console.log('Cancelado.')
      return
    }
  } else {
    const ordered = numberedChats(chats)
    console.log(formatGroupedChats(ordered))
    throw new Error('Pass --chat and --label when stdin is not a terminal.')
  }
  const fallback = chatTitle(chosen)
  const rl = readline.createInterface({ input, output })
  try {
    const label = (await rl.question(`Etiqueta [${fallback}]: `)).trim() || fallback
    const mode = parseMode((await rl.question('Modo all|mentions [all]: ')).trim() || 'all')
    const allowRaw = (await rl.question('Permitir remitentes, separados por coma (vacío = todos en este chat): ')).trim()
    const allow = allowRaw ? allowRaw.split(',').map((item) => item.trim()).filter(Boolean) : []
    const next = upsertLink(loadConfig(cwd), { chat: chosen.jid, label, mode, allow })
    const file = saveLinks(cwd, next)
    console.log(`Listo. ${label} quedó vinculado en ${file}`)
    console.log('Para decir cómo y cuándo responder en este chat: whatsapp-channel reply')
  } finally {
    rl.close()
  }
}

async function unlink(rest: string[]): Promise<void> {
  const cwd = flag(rest, '--project') ?? process.cwd()
  const chat = rest.find((arg) => !arg.startsWith('--')) ?? flag(rest, '--chat')
  if (!chat) throw new Error('Usage: whatsapp-channel unlink <jid>')
  const file = saveLinks(cwd, removeLink(loadConfig(cwd), chat))
  console.log(`Removed ${chat} from ${file}`)
}

async function flush(home: string, rest: string[]): Promise<void> {
  const cwd = flag(rest, '--project') ?? process.cwd()
  const hours = Number(flag(rest, '--hours') ?? '12')
  const client = await connectOrStart({ home, autostart: false })
  const result = await client.request<{ queued: number }>('flush', { cwd, hours })
  client.close()
  console.log(`Queued ${result.queued} stored message(s) from the last ${hours}h.`)
}

async function mockIngest(home: string, rest: string[]): Promise<void> {
  const chat = flag(rest, '--chat')
  const text = flag(rest, '--text')
  if (!chat || !text) throw new Error('Usage: whatsapp-channel mock-ingest --chat <jid> --text <message> [--sender <jid>] [--name <name>]')
  const client = await connectOrStart({ home, mock: true })
  const result = await client.request('ingest', {
    message: {
      chatJid: chat,
      senderJid: flag(rest, '--sender') ?? chat,
      senderName: flag(rest, '--name') ?? null,
      text,
      isGroup: chat.endsWith('@g.us'),
      mentionedJids: (flag(rest, '--mention') ?? '').split(',').map((item) => item.trim()).filter(Boolean),
    },
  })
  client.close()
  console.log(JSON.stringify(result))
}

async function demo(): Promise<void> {
  const result = await runDemo()
  console.log(`Mock home: ${result.home}`)
  console.log(`Project: ${result.project}`)
  console.log('Channel notification that a session would receive:')
  console.log(result.notification.content)
  console.log('meta:', JSON.stringify(result.notification.meta))
  console.log('reply tool result:', JSON.stringify(result.reply))
}

function daemonModule(): { exec: string; args: string[] } {
  const js = fileURLToPath(new URL('./daemon-main.js', import.meta.url))
  const ts = fileURLToPath(new URL('./daemon-main.ts', import.meta.url))
  if (fs.existsSync(js)) return { exec: process.execPath, args: [js] }
  return { exec: process.execPath, args: ['--import', 'tsx', ts] }
}

function readAuth(home: string): { registered: boolean; id?: string } | null {
  const file = path.join(authDir(home), 'creds.json')
  if (!fs.existsSync(file)) return null
  try {
    const creds = JSON.parse(fs.readFileSync(file, 'utf8')) as { registered?: boolean; me?: { id?: string } }
    return { registered: Boolean(creds.registered), id: creds.me?.id }
  } catch {
    return null
  }
}

function readPid(home: string): number | null {
  const file = pidPath(home)
  if (!fs.existsSync(file)) return null
  const pid = Number(fs.readFileSync(file, 'utf8'))
  return Number.isInteger(pid) ? pid : null
}

function daemonAlive(home: string): boolean {
  const pid = readPid(home)
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function applyLinkedLabels(chats: ChatRecord[], home: string, index: LidIndex): ChatRecord[] {
  const labels: { chat: string; label: string }[] = []
  for (const project of readProjectRegistry(home)) {
    try {
      for (const link of loadConfig(project.cwd).links) {
        if (link.label.trim()) labels.push({ chat: link.chat, label: link.label.trim() })
      }
    } catch {
      // Ignore a broken links file.
    }
  }
  if (labels.length === 0) return chats
  return chats.map((chat) => {
    if (chat.name?.trim()) return chat
    const hit = labels.find((link) => index.sameChat(link.chat, chat.jid))
    return hit ? { ...chat, name: hit.label } : chat
  })
}

const FLAGS_WITH_VALUE = new Set([
  '--project',
  '--chat',
  '--label',
  '--mode',
  '--allow',
  '--hours',
  '--sender',
  '--name',
  '--mention',
  '--pairing',
  '--policy',
  '--policy-file',
  '--reply',
])

function positionalArgs(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') {
      out.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      if (FLAGS_WITH_VALUE.has(arg)) i += 1
      continue
    }
    out.push(arg)
  }
  return out
}

function pluginRoot(): string {
  return path.resolve(fileURLToPath(new URL('..', import.meta.url)))
}

async function launchClaude(rest: string[]): Promise<void> {
  const forwarded = rest[0] === '--' ? rest.slice(1) : rest
  const args = [
    '--plugin-dir',
    pluginRoot(),
    '--dangerously-load-development-channels',
    'plugin:whatsapp-channel@inline',
    ...forwarded,
  ]
  const child = spawn('claude', args, { stdio: 'inherit', env: process.env })
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (exitCode) => resolve(exitCode ?? 0))
  })
  process.exitCode = code
}

function parseReplyMode(value: string | undefined): ReplyMode {
  if (value === 'ask' || value === 'auto') return value
  throw new Error('reply must be "ask" or "auto".')
}

function findLinkByQuery(links: ChatLink[], query: string): ChatLink | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const exact = links.filter((link) => link.chat === query || link.label.toLowerCase() === q)
  if (exact.length === 1) return exact[0]!
  const partial = links.filter(
    (link) => link.label.toLowerCase().includes(q) || link.chat.toLowerCase().includes(q),
  )
  if (partial.length === 1) return partial[0]!
  if (partial.length > 1) {
    throw new Error(`Several linked chats match "${query}": ${partial.map((link) => link.label).join(', ')}`)
  }
  return null
}

function describeReply(mode: ReplyMode): string {
  return mode === 'auto'
    ? 'auto: Claude puede mandar la respuesta sin pedirte permiso en la terminal'
    : 'ask: Claude prepara la respuesta y espera que la apruebes en la terminal'
}

async function replyCommand(rest: string[]): Promise<void> {
  const cwd = flag(rest, '--project') ?? process.cwd()
  const config = loadConfig(cwd)
  const chatQuery = flag(rest, '--chat')
  const modeFlag = flag(rest, '--mode') ?? flag(rest, '--reply')
  const policyFlag = flag(rest, '--policy')
  const policyFile = flag(rest, '--policy-file')
  let policyText = policyFlag
  if (policyFile) policyText = fs.readFileSync(policyFile, 'utf8')

  if (modeFlag || policyText !== undefined) {
    if (chatQuery) {
      const link = findLinkByQuery(config.links, chatQuery)
      if (!link) throw new Error(`No linked chat matches "${chatQuery}".`)
      if (modeFlag) {
        if (modeFlag === 'default' || modeFlag === 'inherit') delete link.reply
        else link.reply = parseReplyMode(modeFlag)
      }
      if (policyText !== undefined) {
        const trimmed = policyText.trim()
        if (!trimmed || trimmed === '-') delete link.policy
        else link.policy = trimmed.slice(0, 8000)
      }
    } else if (modeFlag) {
      config.reply = parseReplyMode(modeFlag)
    } else {
      throw new Error('A policy belongs to one chat. Pass --chat <label>.')
    }
    const file = saveLinks(cwd, config)
    console.log(`Guardado en ${file}`)
    printReplySummary(config)
    return
  }

  if (!input.isTTY) {
    printReplySummary(config)
    return
  }
  await interactiveReply(cwd)
}

function printReplySummary(config: ReturnType<typeof loadConfig>): void {
  console.log(`Reply del proyecto: ${describeReply(config.reply)}`)
  console.log('Valores posibles: ask | auto. Un chat puede tener el suyo, o heredar el del proyecto.')
  if (config.links.length === 0) {
    console.log('Este proyecto no tiene chats vinculados.')
    return
  }
  for (const link of config.links) {
    const mode = link.reply ?? config.reply
    const source = link.reply ? 'este chat' : 'proyecto'
    console.log(`- ${link.label}`)
    console.log(`    reply: ${mode} (${source})`)
    console.log(`    política: ${link.policy ? link.policy.replace(/\s+/g, ' ') : '(sin política)'}`)
  }
}

async function interactiveReply(cwd: string): Promise<void> {
  const rl = readline.createInterface({ input, output })
  try {
    let config = loadConfig(cwd)
    printReplySummary(config)
    console.log('')
    console.log('0. Cambiar el reply por defecto del proyecto')
    config.links.forEach((link, index) => {
      console.log(`${index + 1}. Editar ${link.label}`)
    })
    const answer = (await rl.question('Número (vacío para salir): ')).trim()
    if (!answer) return
    const choice = Number(answer)
    if (!Number.isInteger(choice) || choice < 0 || choice > config.links.length) {
      throw new Error('Elegí un número de la lista.')
    }
    if (choice === 0) {
      const mode = (await rl.question(`Reply del proyecto ask|auto [${config.reply}]: `)).trim() || config.reply
      config.reply = parseReplyMode(mode)
    } else {
      const link = config.links[choice - 1]!
      const current = link.reply ?? `hereda ${config.reply}`
      const mode = (await rl.question(`Reply para ${link.label} ask|auto|default [${current}]: `)).trim()
      if (mode === 'default' || mode === 'inherit') delete link.reply
      else if (mode) link.reply = parseReplyMode(mode)
      console.log('Política: cómo, cuándo y por qué escribir en este chat.')
      console.log('Escribí el texto. Una línea con solo "." termina. "-" borra la política. Vacío no cambia.')
      const lines: string[] = []
      let ended = false
      while (!ended) {
        const line = await rl.question('')
        if (line === '.') {
          ended = true
          break
        }
        if (lines.length === 0 && line.trim() === '') {
          ended = true
          break
        }
        if (lines.length === 0 && line.trim() === '-') {
          delete link.policy
          ended = true
          break
        }
        lines.push(line)
      }
      if (lines.length > 0) link.policy = lines.join('\n').trim().slice(0, 8000)
    }
    const file = saveLinks(cwd, config)
    console.log(`Guardado en ${file}`)
    printReplySummary(loadConfig(cwd))
  } finally {
    rl.close()
  }
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) return undefined
  return value
}

function parseMode(value: string | undefined): LinkMode {
  if (!value || value === 'all') return 'all'
  if (value === 'mentions') return 'mentions'
  throw new Error('mode must be "all" or "mentions".')
}

function parseAllow(argv: string[]): string[] {
  const values: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--allow' && argv[i + 1] && !argv[i + 1]?.startsWith('--')) {
      values.push(...argv[i + 1]!.split(',').map((item) => item.trim()).filter(Boolean))
    }
  }
  return values
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function helpText(): string {
  return `whatsapp-channel — personal WhatsApp channel for Claude Code

  login [--pairing <phone>]     Show a QR (or pairing code) and save auth
  status                        Auth, daemon, and this project's links
  daemon [--foreground] [--mock]
  daemon stop
  link [name-or-number] [--chat <jid> --label <name>] [--mode all|mentions] [--allow <numbers>]
  reply [--chat <label>] [--mode ask|auto|default] [--policy <text>] [--policy-file <path>]
  claude [claude args...]     Start Claude Code with this WhatsApp channel
  unlink <jid>
  flush [--hours 12]            Re-queue stored messages from linked chats
  doctor                        Check Node, Claude Code, socket, tunnel, daemon and links
  remote setup --host <ssh-host> --socket <server daemon.sock>
                                Use a daemon on a VPS through an SSH tunnel (launchd or systemd --user keeps it up)
  remote status | sync | uninstall
  logs [--follow] [--component daemon|transport|mcp] [--since 2h] [--level warn] [--grep text]
                                Diagnostic logs (~/.claude-whatsapp/logs); see logs --help
  meeting [--title <text>] [--setup] [--model small|mini]
                                Record a call on this Mac (mic + other side), transcribe it locally
                                in Spanish (Voxtral, MLX) into ./meetings/, and hand it to this project's Claude session
  meeting process <audio-dir> [--title <text>]   Transcribe an existing recording again
  meeting devices               List audio inputs and apps that play audio
  mcp [--project <dir>] [--channel]
                                Run the MCP server over stdio (tools-only by default for Orca/Codex/Claude Chat UI)
  orca sessions | link <id> | unlink | status | bridge | install | uninstall
                                Bridge WhatsApp messages and meetings into Orca Chat UI sessions
  mock-ingest --chat <jid> --text <message> [--sender <jid>] [--name <name>]
  demo                          In-memory round trip, no WhatsApp account
  plugin-path                   Directory to pass to claude --plugin-dir

State lives in ~/.claude-whatsapp/ (override with WHATSAPP_CHANNEL_HOME).
Diagnostic logging is on by default; WHATSAPP_CHANNEL_DEBUG=info|0 makes it quieter.
Set WHATSAPP_CHANNEL_TRANSPORT=mock to run the daemon without Baileys.`
}

async function runMcp(home: string, rest: string[]): Promise<void> {
  const cwd = path.resolve(flag(rest, '--project') ?? process.cwd())
  const mode = rest.includes('--channel') ? 'channel' : 'tools'
  const safe = path.basename(cwd).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) || 'project'
  const logger = createLogger({
    home,
    component: 'mcp',
    file: `mcp-${mode}-${safe}`,
  })
  logger.info('mcp_start', { cwd, mode, pid: process.pid })
  const server = createChannelServer({ cwd, home, mode, logger })
  const transport = new StdioServerTransport()
  await server.connect(transport)
  logger.info('mcp_connected_stdio', { mode })
  if (mode === 'channel') {
    server.flushBacklog().catch((error: unknown) => {
      logger.error('initial_flush_failed', { error })
      console.error(`[whatsapp-channel] startup: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

function refuseInRemoteMode(home: string, what: string): void {
  const remote = remoteConfig(home)
  if (!remote) return
  throw new Error(
    `Remote mode is on (${remote.socket}), so "${what}" does not run on this computer: the daemon lives on ${remote.host ?? 'the remote host'}.\n` +
      `  Status:  whatsapp-channel status   |   whatsapp-channel remote status\n` +
      `  On the VPS: ssh ${remote.host ?? '<host>'} docker compose logs daemon   (or: systemctl status whatsapp-channel)\n` +
      `  Back to local mode: whatsapp-channel remote uninstall`,
  )
}

/** Save a links file and tell the daemon (local or remote) about it right away. */
function saveLinks(cwd: string, config: ProjectConfig): string {
  const file = saveConfig(cwd, config)
  pendingSyncs.push(syncLinks(cwd))
  return file
}

async function syncLinks(cwd: string): Promise<void> {
  const home = homeDir()
  try {
    const client = await connectOrStart({ home, autostart: false, timeoutMs: 1_500 })
    await client.request('register_project', { cwd })
    client.close()
  } catch {
    if (remoteConfig(home)) console.error('(the remote daemon is unreachable; it gets this change the next time a session or command connects)')
  }
}

async function remoteCommand(home: string, rest: string[]): Promise<void> {
  const sub = rest[0] ?? 'status'
  if (sub === 'setup') {
    const host = flag(rest, '--host')
    if (!host) throw new Error('Usage: whatsapp-channel remote setup --host <ssh-host> --socket <daemon.sock path on the server> [--local-socket <local path>] [--no-load]')
    const remoteSocket = flag(rest, '--remote-socket') ?? flag(rest, '--socket')
    if (!remoteSocket) throw new Error('Pass --socket <path of daemon.sock on the server>, the absolute path of state/daemon.sock in the server folder.')
    if (!remoteSocket.startsWith('/')) throw new Error(`--socket must be an absolute path on the server (got "${remoteSocket}").`)
    const socket = path.resolve(flag(rest, '--local-socket') ?? path.join(home, 'remote.sock'))
    if (daemonAlive(home) && !rest.includes('--force')) {
      throw new Error(`A local daemon is running (pid ${readPid(home)}). Stop it first (whatsapp-channel daemon stop): two daemons must never share the WhatsApp creds.`)
    }
    ensureHome(home)
    const logFile = path.join(home, 'logs', 'tunnel.log')
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
    const sshArgs = tunnelArgs(host, socket, remoteSocket)
    const noLoad = rest.includes('--no-load')
    if (process.platform === 'darwin') {
      const plist = launchAgentPath()
      fs.mkdirSync(path.dirname(plist), { recursive: true })
      fs.writeFileSync(plist, launchAgentPlist('/usr/bin/ssh', sshArgs, logFile), { mode: 0o644 })
      console.log(`wrote ${plist}`)
    } else if (process.platform === 'linux') {
      const unit = systemdUserUnitPath()
      fs.mkdirSync(path.dirname(unit), { recursive: true })
      fs.writeFileSync(unit, systemdUserUnit('/usr/bin/ssh', sshArgs, logFile), { mode: 0o644 })
      console.log(`wrote ${unit}`)
    } else {
      throw new Error(`remote setup supports macOS (launchd) and Linux (systemd --user). On ${process.platform}, run the tunnel by hand: ssh ${sshArgs.join(' ')}`)
    }
    const file = writeChannelFileConfig(home, { ...(readChannelFileConfig(home) ?? {}), mode: 'remote', socket, host, remoteSocket })
    console.log(`wrote ${file}`)
    if (!rest.includes('--no-token')) fetchRemoteToken(home, host, remoteSocket)
    if (noLoad) {
      console.log('not loaded (--no-load).')
      return
    }
    if (process.platform === 'darwin') {
      launchctl(['bootout', `${launchDomain()}/${TUNNEL_LABEL}`])
      const boot = launchctl(['bootstrap', launchDomain(), launchAgentPath()])
      if (boot.code !== 0) throw new Error(`launchctl bootstrap failed: ${boot.out}`)
    } else {
      systemctlUser(['daemon-reload'])
      const boot = systemctlUser(['enable', '--now', TUNNEL_UNIT])
      systemctlUser(['restart', TUNNEL_UNIT])
      if (boot.code !== 0) throw new Error(`systemctl --user failed: ${boot.out}`)
    }
    console.log('tunnel started; waiting for the remote daemon...')
    const deadline = Date.now() + 20_000
    let last: unknown = null
    while (Date.now() < deadline) {
      try {
        const client = await DaemonClient.connect(home, 1_500)
        const pong = await client.request<{ connection?: string }>('ping')
        client.close()
        console.log(`remote daemon reachable, WhatsApp connection: ${pong.connection ?? '?'}`)
        await remoteSync(home)
        return
      } catch (error) {
        last = error
        await sleep(500)
      }
    }
    throw new Error(`The tunnel did not reach the daemon in 20s: ${last instanceof Error ? last.message : String(last)}. See ${logFile}`)
  }
  if (sub === 'status') {
    const fileConfig = readChannelFileConfig(home)
    const remote = remoteConfig(home)
    console.log(`config: ${fileConfig ? JSON.stringify(fileConfig) : '(none: local mode)'}`)
    console.log(`mode: ${remote ? `remote (${remote.source})` : 'local'}`)
    console.log(`socket: ${clientSocketPath(home)} ${fs.existsSync(clientSocketPath(home)) ? '(exists)' : '(missing)'}`)
    if (process.platform === 'linux') {
      const unit = tunnelUnitState()
      console.log(`systemd user unit ${TUNNEL_UNIT}: ${fs.existsSync(systemdUserUnitPath()) ? 'installed' : 'not installed'}, ${unit.state ?? '?'}`)
    }
    if (process.platform === 'darwin') {
      const agent = tunnelAgentState()
      console.log(`launch agent ${TUNNEL_LABEL}: ${fs.existsSync(launchAgentPath()) ? 'installed' : 'not installed'}, ${agent.loaded ? `loaded, state=${agent.state ?? '?'}${agent.pid ? ` pid=${agent.pid}` : ''}${agent.lastExit ? ` last exit=${agent.lastExit}` : ''}` : 'not loaded'}`)
    }
    try {
      const started = Date.now()
      const client = await DaemonClient.connect(home, 2_000)
      const pong = await client.request<{ connection?: string; now?: number }>('ping')
      client.close()
      console.log(`daemon: reachable in ${Date.now() - started} ms, WhatsApp connection ${pong.connection ?? '?'}`)
    } catch (error) {
      console.log(`daemon: unreachable (${error instanceof Error ? error.message : String(error)})`)
    }
    return
  }
  if (sub === 'sync') {
    await remoteSync(home)
    return
  }
  if (sub === 'export-configs') {
    for (const item of exportProjectConfigs(home)) console.log(`exported ${item.cwd} (${item.links} link(s))`)
    return
  }
  if (sub === 'uninstall') {
    if (process.platform === 'darwin') {
      launchctl(['bootout', `${launchDomain()}/${TUNNEL_LABEL}`])
      try {
        fs.unlinkSync(launchAgentPath())
        console.log(`removed ${launchAgentPath()}`)
      } catch {
        // not installed
      }
    }
    if (process.platform === 'linux') {
      systemctlUser(['disable', '--now', TUNNEL_UNIT])
      try {
        fs.unlinkSync(systemdUserUnitPath())
        console.log(`removed ${systemdUserUnitPath()}`)
      } catch {
        // not installed
      }
      systemctlUser(['daemon-reload'])
    }
    const current = readChannelFileConfig(home)
    if (current) {
      writeChannelFileConfig(home, { ...current, mode: 'local' })
      console.log('config.json set to mode=local (host kept for a later "remote setup").')
    }
    console.log('Local mode. A session started now may start a local daemon: only do that if the remote daemon is stopped.')
    return
  }
  throw new Error('Usage: whatsapp-channel remote setup --host <ssh-host> [--remote-socket <path>] | status | sync | uninstall')
}

/**
 * The daemon only accepts clients that present its token. Copy it from the server
 * (next to daemon.sock) over ssh, so a fresh laptop can talk to the remote daemon.
 */
function fetchRemoteToken(home: string, host: string, remoteSocket: string): void {
  const remoteToken = path.posix.join(path.posix.dirname(remoteSocket), 'token')
  const quoted = "'" + remoteToken.replace(/'/g, "'\\''") + "'"
  const result = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, `cat ${quoted}`], { encoding: 'utf8' })
  const token = (result.stdout ?? '').trim()
  if (result.status !== 0 || !/^[0-9a-f]{32,}$/.test(token)) {
    console.error(`(could not read the daemon token ${remoteToken} on ${host}; copy it to ${path.join(home, 'token')} yourself)`)
    return
  }
  const local = path.join(home, 'token')
  let previous = ''
  try {
    previous = fs.readFileSync(local, 'utf8').trim()
  } catch {
    previous = ''
  }
  if (previous === token) {
    console.log('daemon token already matches the server')
    return
  }
  fs.writeFileSync(local, token + '\n', { mode: 0o600 })
  console.log(`copied the daemon token from ${host}:${remoteToken}`)
}

/** Send every registered project's links to the daemon (needed by a remote daemon to route while no session is open). */
async function remoteSync(home: string): Promise<void> {
  const client = await connectOrStart({ home, autostart: false, timeoutMs: 2_000 })
  let count = 0
  for (const project of readProjectRegistry(home)) {
    if (!fs.existsSync(path.join(project.cwd, '.whatsapp-links.json'))) continue
    await client.request('register_project', { cwd: project.cwd })
    count += 1
  }
  client.close()
  console.log(`synced links of ${count} project(s) to the daemon`)
}
