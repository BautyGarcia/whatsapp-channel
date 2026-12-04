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
import { spawn } from 'node:child_process'
import { loadConfig, removeLink, saveConfig, upsertLink, type ChatLink, type LinkMode, type ReplyMode } from './config.js'
import { formatGroupedChats, numberedChats, selectChat, chatTitle } from './selector.js'
import { runDemo } from './demo.js'
import { authDir, ensureHome, homeDir, mediaDir, pidPath, readProjectRegistry, rememberProject } from './paths.js'
import type { ChatRecord } from './types.js'

const args = process.argv.slice(2)
const command = args[0] ?? 'help'

try {
  await main(command, args.slice(1))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function main(cmd: string, rest: string[]): Promise<void> {
  const home = homeDir()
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
  console.log(`daemon: ${daemonAlive(home) ? `running pid ${readPid(home)}` : 'stopped'}`)
  try {
    const client = await DaemonClient.connect(home, 400)
    const report = await client.request<{
      transport: string
      connection: { state: string; detail?: string; selfIds?: string[] }
      subscribers: number
      projects: { cwd: string; links: number; pending: number; reply: string }[]
    }>('status')
    console.log(`transport: ${report.transport}`)
    console.log(`connection: ${report.connection.state}${report.connection.detail ? ` (${report.connection.detail})` : ''}`)
    if (report.connection.selfIds?.length) console.log(`self: ${report.connection.selfIds.join(', ')}`)
    console.log(`subscribers: ${report.subscribers}`)
    for (const project of report.projects) {
      console.log(`project ${project.cwd}: ${project.links} link(s), ${project.pending} pending, reply ${project.reply}`)
    }
    client.close()
  } catch {
    console.log('connection: daemon is not accepting clients')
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
    const file = saveConfig(cwd, next)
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
    const file = saveConfig(cwd, next)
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
  const file = saveConfig(cwd, removeLink(loadConfig(cwd), chat))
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
    const file = saveConfig(cwd, config)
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
    const file = saveConfig(cwd, config)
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
  mock-ingest --chat <jid> --text <message> [--sender <jid>] [--name <name>]
  demo                          In-memory round trip, no WhatsApp account
  plugin-path                   Directory to pass to claude --plugin-dir

State lives in ~/.claude-whatsapp/ (override with WHATSAPP_CHANNEL_HOME).
Set WHATSAPP_CHANNEL_TRANSPORT=mock to run the daemon without Baileys.`
}