import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectOrStart } from './client.js'
import { createLogger, logsDir } from './log.js'
import { OrcaBridge } from './orca-bridge.js'
import {
  createOrcaCli,
  linkOrcaProject,
  ORCA_BRIDGE_LABEL,
  orcaBridgeAgentState,
  orcaCliVersion,
  orcaConfigPath,
  orcaLaunchAgentPath,
  orcaLaunchAgentPlist,
  readOrcaConfig,
  resolveOrcaBin,
  unlinkOrcaProject,
  writeOrcaConfig,
} from './orca.js'
import { clientSocketPath, ensureHome, linksPath, remoteConfig } from './paths.js'
import { launchctl, launchDomain } from './remote.js'

export async function runOrcaCommand(home: string, rest: string[]): Promise<void> {
  const sub = rest[0] ?? 'help'
  const args = rest.slice(1)
  switch (sub) {
    case 'sessions':
      await orcaSessions(home, args)
      return
    case 'link':
      await orcaLink(home, args)
      return
    case 'unlink':
      orcaUnlink(home, args)
      return
    case 'status':
      await orcaStatus(home)
      return
    case 'bridge':
      await orcaBridge(home, args)
      return
    case 'install':
      orcaInstall(home, args)
      return
    case 'uninstall':
      orcaUninstall()
      return
    case 'help':
    case '--help':
    case '-h':
      console.log(orcaHelpText())
      return
    default:
      throw new Error(`Unknown orca subcommand "${sub}".\n\n${orcaHelpText()}`)
  }
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0 || index + 1 >= args.length) return undefined
  return args[index + 1]
}

function requireOrcaBin(home: string, override?: string): string {
  const saved = readOrcaConfig(home).orcaBin
  const bin = resolveOrcaBin(override ?? saved)
  if (!bin) {
    throw new Error(
      'Could not find the "orca" CLI. Install Orca (https://orca.dev) or set ORCA_BIN=/path/to/orca (on macOS it is usually /Applications/Orca.app/Contents/Resources/bin/orca).',
    )
  }
  return bin
}

async function orcaSessions(home: string, args: string[]): Promise<void> {
  const bin = requireOrcaBin(home, flag(args, '--orca-bin'))
  const cli = createOrcaCli(bin)
  const sessions = await cli.listSessions()
  if (args.includes('--json')) {
    console.log(JSON.stringify(sessions, null, 2))
    return
  }
  if (sessions.length === 0) {
    console.log('No active Orca agent sessions found. Open a Chat UI session in Orca first.')
    return
  }
  const linkedById = new Map(readOrcaConfig(home).projects.map((p) => [p.sessionId, p]))
  console.log(`Orca sessions (${sessions.length}):`)
  for (const s of sessions) {
    const linked = linkedById.get(s.id)
    const parts = [s.id]
    if (s.agent) parts.push(`agent=${s.agent}`)
    if (s.kind) parts.push(`kind=${s.kind}`)
    if (s.state) parts.push(`state=${s.state}`)
    if (s.worktree) parts.push(`worktree=${s.worktree}`)
    if (s.cwd) parts.push(`cwd=${s.cwd}`)
    if (linked) parts.push(`[linked: ${linked.cwd}]`)
    console.log(`  ${parts.join('  ')}`)
  }
}

async function orcaLink(home: string, args: string[]): Promise<void> {
  const positional = args.filter((item, idx) => {
    if (item.startsWith('--')) return false
    const prev = args[idx - 1]
    if (prev && ['--project', '--label', '--orca-bin'].includes(prev)) return false
    return true
  })
  const rawSessionId = positional[0]
  if (!rawSessionId) {
    throw new Error('Usage: whatsapp-channel orca link <orca_session_id> [--project <dir>] [--label <name>]')
  }
  const projectDir = path.resolve(flag(args, '--project') ?? process.cwd())
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory does not exist: ${projectDir}`)
  }
  const orcaBin = resolveOrcaBin(flag(args, '--orca-bin')) ?? undefined
  const binding = linkOrcaProject(home, projectDir, rawSessionId, {
    label: flag(args, '--label'),
    orcaBin,
  })
  console.log(`Linked Orca session for ${binding.cwd}:`)
  console.log(`  session: ${binding.sessionId}`)
  console.log(`  config:  ${orcaConfigPath(home)}`)
  if (!fs.existsSync(linksPath(binding.cwd))) {
    console.log('  note:    this project has no .whatsapp-links.json yet; run "whatsapp-channel link" in it.')
  } else {
    try {
      const client = await connectOrStart({ home, autostart: false, timeoutMs: 1_500 })
      await client.request('register_project', { cwd: binding.cwd })
      client.close()
    } catch {
      // daemon may be offline right now; the bridge registers on connect
    }
  }
  const agent = process.platform === 'darwin' ? orcaBridgeAgentState() : { loaded: false }
  if (agent.loaded) {
    console.log('  bridge:  LaunchAgent is running and will pick up this binding automatically.')
  } else {
    console.log('  next:    run "whatsapp-channel orca install" (background) or "whatsapp-channel orca bridge" (foreground).')
  }
}

function orcaUnlink(home: string, args: string[]): void {
  const projectDir = path.resolve(flag(args, '--project') ?? process.cwd())
  const removed = unlinkOrcaProject(home, projectDir)
  if (!removed) {
    console.log(`No Orca binding found for ${projectDir}.`)
    return
  }
  console.log(`Unlinked Orca session for ${projectDir}.`)
}

async function orcaStatus(home: string): Promise<void> {
  const config = readOrcaConfig(home)
  const bin = resolveOrcaBin(config.orcaBin)
  console.log(`Config:  ${orcaConfigPath(home)}`)
  if (bin) {
    const version = orcaCliVersion(bin)
    console.log(`Orca:    ${bin}${version ? ` (v${version})` : ''}`)
  } else {
    console.log('Orca:    not found (install Orca or set ORCA_BIN)')
  }

  let activeIds = new Set<string>()
  if (bin) {
    const cli = createOrcaCli(bin)
    const status = await cli.status()
    if (status.ok) {
      console.log(
        `Runtime: app=${status.appRunning ? 'running' : 'stopped'} state=${status.runtimeState ?? 'unknown'} reachable=${status.runtimeReachable ? 'yes' : 'no'}`,
      )
      try {
        const sessions = await cli.listSessions()
        activeIds = new Set(sessions.map((s) => s.id))
      } catch {
        // ignore
      }
    } else {
      console.log(`Runtime: unreachable (${status.error ?? 'unknown error'})`)
    }
  }

  const remote = remoteConfig(home)
  const sock = clientSocketPath(home)
  try {
    const client = await connectOrStart({ home, autostart: false, timeoutMs: 1_500 })
    const daemonStatus = await client.request<{ connection?: { state?: string }; subscribers?: number }>('status')
    client.close()
    console.log(
      `Daemon:  connected (${remote ? `remote ${remote.host ?? sock}` : sock}, whatsapp=${daemonStatus.connection?.state ?? 'unknown'}, subscribers=${daemonStatus.subscribers ?? 0})`,
    )
  } catch (error) {
    console.log(`Daemon:  unreachable at ${sock} (${error instanceof Error ? error.message : String(error)})`)
  }

  if (process.platform === 'darwin') {
    const agent = orcaBridgeAgentState()
    const plistExists = fs.existsSync(orcaLaunchAgentPath())
    console.log(
      `Bridge:  ${agent.loaded ? `loaded (${agent.state ?? 'unknown'}${agent.pid ? `, pid ${agent.pid}` : ''})` : plistExists ? 'plist installed, not loaded' : 'not installed'}`,
    )
  }

  if (config.projects.length === 0) {
    console.log('Projects: none linked. Run "whatsapp-channel orca link <orca_session_id>" inside a project.')
    return
  }
  console.log(`Projects (${config.projects.length}):`)
  for (const project of config.projects) {
    const hasLinks = fs.existsSync(linksPath(project.cwd))
    const sessionState = bin ? (activeIds.has(project.sessionId) ? 'active' : 'not listed') : 'unknown'
    console.log(`  - ${project.cwd}`)
    console.log(`      session: ${project.sessionId} (${sessionState})`)
    console.log(`      links:   ${hasLinks ? 'ok' : 'missing .whatsapp-links.json'}`)
  }
}

async function orcaBridge(home: string, args: string[]): Promise<void> {
  ensureHome(home)
  const bin = requireOrcaBin(home, flag(args, '--orca-bin'))
  const logger = createLogger({ home, component: 'orca', file: 'orca-bridge' })
  const cli = createOrcaCli(bin)
  const bridge = new OrcaBridge({ home, orca: cli, logger })
  logger.info('orca_bridge_start', { home, orcaBin: bin, projects: readOrcaConfig(home).projects.length })
  console.log(`whatsapp-channel orca bridge running (orca=${bin}, config=${orcaConfigPath(home)})`)
  await bridge.start()

  await new Promise<void>((resolve) => {
    const shutdown = (signal: string) => {
      logger.info('orca_bridge_stop', { signal })
      bridge.stop()
      resolve()
    }
    process.once('SIGINT', () => shutdown('SIGINT'))
    process.once('SIGTERM', () => shutdown('SIGTERM'))
  })
}

function orcaInstall(home: string, args: string[]): void {
  if (process.platform !== 'darwin') {
    throw new Error('Automatic background install is currently implemented for macOS (launchd). On Linux, run "whatsapp-channel orca bridge" under systemd --user.')
  }
  ensureHome(home)
  const bin = requireOrcaBin(home, flag(args, '--orca-bin'))
  const config = readOrcaConfig(home)
  if (config.orcaBin !== bin) {
    config.orcaBin = bin
    writeOrcaConfig(home, config)
  }
  const cliPath = resolveCliEntry()
  const logDir = logsDir(home)
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 })
  const logFile = path.join(logDir, 'orca-bridge-stdio.log')
  const plistPath = orcaLaunchAgentPath()
  fs.mkdirSync(path.dirname(plistPath), { recursive: true })
  fs.writeFileSync(
    plistPath,
    orcaLaunchAgentPlist({
      nodePath: process.execPath,
      cliPath,
      home,
      orcaBin: bin,
      logFile,
    }),
    { mode: 0o644 },
  )
  const domain = launchDomain()
  launchctl(['bootout', `${domain}/${ORCA_BRIDGE_LABEL}`])
  const boot = launchctl(['bootstrap', domain, plistPath])
  if (boot.code !== 0) {
    throw new Error(`launchctl bootstrap failed: ${boot.out}`)
  }
  console.log(`Installed and started LaunchAgent ${ORCA_BRIDGE_LABEL}:`)
  console.log(`  plist: ${plistPath}`)
  console.log(`  orca:  ${bin}`)
  console.log(`  log:   ${logFile}`)
}

function orcaUninstall(): void {
  if (process.platform !== 'darwin') {
    console.log('No LaunchAgent on this platform.')
    return
  }
  launchctl(['bootout', `${launchDomain()}/${ORCA_BRIDGE_LABEL}`])
  const plistPath = orcaLaunchAgentPath()
  try {
    fs.unlinkSync(plistPath)
    console.log(`Removed ${plistPath}`)
  } catch {
    console.log('LaunchAgent was not installed.')
  }
}

function resolveCliEntry(): string {
  const js = fileURLToPath(new URL('./cli.js', import.meta.url))
  if (fs.existsSync(js)) return path.resolve(js)
  throw new Error('Could not find built dist/cli.js. Run "npm run build" first.')
}

function orcaHelpText(): string {
  return `whatsapp-channel orca — bridge WhatsApp messages & meetings into Orca Chat UI (Claude & Codex)

  orca sessions [--json]        List active Orca agent sessions and their orca_session_id
  orca link <orca_session_id> [--project <dir>] [--label <name>]
                                Bind a project directory to an Orca Chat UI session
  orca unlink [--project <dir>] Remove a project's Orca session binding
  orca status                   Check orca CLI, Orca runtime, daemon.sock, bridge, and linked projects
  orca bridge                   Run the WhatsApp -> Orca bridge in the foreground
  orca install                  Install and start the macOS LaunchAgent for the Orca bridge
  orca uninstall                Stop and remove the macOS LaunchAgent`
}
