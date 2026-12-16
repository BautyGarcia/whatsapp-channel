import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DaemonClient } from './client.js'
import { loadConfig } from './config.js'
import { linksPath, clientSocketPath, readChannelFileConfig, remoteConfig } from './paths.js'

type Check = { level: 'ok' | 'warn' | 'fail'; name: string; detail: string }

function version(cmd: string, args: string[]): string | null {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 })
  if (result.error || result.status !== 0) return null
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n')[0] ?? ''
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** Read-only health check. Returns the process exit code (1 when something fails). */
export async function runDoctor(home: string, cwd: string): Promise<number> {
  const checks: Check[] = []
  const add = (level: Check['level'], name: string, detail: string) => checks.push({ level, name, detail })

  const node = process.versions.node
  add(compareVersions(node, '22.13.0') >= 0 ? 'ok' : 'fail', 'node', `${node}${compareVersions(node, '22.13.0') >= 0 ? '' : ' (need 22.13 or newer for node:sqlite)'}`)

  const claude = version('claude', ['--version'])
  if (claude === null) add('warn', 'claude', 'claude CLI not found on PATH (needed to open a session with the channel)')
  else add('ok', 'claude', claude)

  add(fs.existsSync(home) ? 'ok' : 'warn', 'state dir', `${home}${fs.existsSync(home) ? '' : ' (created on first login or daemon start)'}`)

  let remote: ReturnType<typeof remoteConfig> = null
  try {
    remote = remoteConfig(home)
  } catch (error) {
    add('fail', 'config.json', error instanceof Error ? error.message : String(error))
  }
  const fileConfig = (() => {
    try {
      return readChannelFileConfig(home)
    } catch {
      return null
    }
  })()
  add('ok', 'mode', remote ? `remote: daemon on ${remote.host ?? 'another machine'} via ${remote.socket}` : 'local: daemon on this computer')
  if (!remote && fileConfig?.mode === 'local') add('ok', 'config.json', 'mode=local')

  const socket = clientSocketPath(home)
  add(fs.existsSync(socket) ? 'ok' : 'warn', 'socket', `${socket} ${fs.existsSync(socket) ? 'exists' : 'missing (daemon or tunnel not running)'}`)

  if (remote && process.platform === 'darwin') {
    const agent = spawnSync('launchctl', ['print', `gui/${process.getuid?.() ?? 501}/com.whatsapp-channel.tunnel`], { encoding: 'utf8' })
    add(agent.status === 0 ? 'ok' : 'fail', 'tunnel', agent.status === 0 ? 'LaunchAgent com.whatsapp-channel.tunnel is loaded' : 'LaunchAgent not loaded: whatsapp-channel remote setup --host <ssh-host> --socket <path>')
  }
  if (remote && process.platform === 'linux') {
    const unit = spawnSync('systemctl', ['--user', 'is-active', 'whatsapp-channel-tunnel.service'], { encoding: 'utf8' })
    add(unit.status === 0 ? 'ok' : 'fail', 'tunnel', unit.status === 0 ? 'systemd user unit whatsapp-channel-tunnel is active' : `systemd user unit not active (${(unit.stdout ?? '').trim() || 'unknown'})`)
  }
  if (remote) {
    const ssh = remote.host ? version('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', remote.host, 'true']) : null
    if (remote.host) add(ssh === null ? 'warn' : 'ok', 'ssh', ssh === null ? `cannot log in to ${remote.host} without a password (check keys / ssh config)` : `ssh ${remote.host} works`)
  }

  try {
    const client = await DaemonClient.connect(home, 2_000)
    const status = await client.request<{
      transport: string
      connection: { state: string; detail?: string }
      subscribers: number
      projects: { cwd: string; links: number; pending: number }[]
    }>('status')
    client.close()
    add(status.connection.state === 'open' ? 'ok' : 'warn', 'daemon', `reachable; WhatsApp connection ${status.connection.state}${status.connection.detail ? ` (${status.connection.detail})` : ''}; transport ${status.transport}; ${status.subscribers} session(s) subscribed`)
    const mine = status.projects.find((project) => path.resolve(project.cwd) === path.resolve(cwd))
    if (mine && mine.pending > 0) add('warn', 'pending', `${mine.pending} message(s) pending for this project (delivered when a session subscribes)`)
  } catch (error) {
    add('fail', 'daemon', `not reachable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const links = linksPath(cwd)
  if (!fs.existsSync(links)) {
    add('warn', 'links', `${links} not found: run "whatsapp-channel link" in the project folder`)
  } else {
    try {
      const config = loadConfig(cwd)
      add(config.links.length > 0 ? 'ok' : 'warn', 'links', `${config.links.length} linked chat(s), reply ${config.reply}: ${config.links.map((link) => link.label).join(', ') || '(none)'}`)
    } catch (error) {
      add('fail', 'links', error instanceof Error ? error.message : String(error))
    }
  }

  const icon = { ok: '[ok]  ', warn: '[warn]', fail: '[FAIL]' }
  for (const check of checks) console.log(`${icon[check.level]} ${check.name}: ${check.detail}`)
  const fails = checks.filter((check) => check.level === 'fail').length
  console.log(fails === 0 ? 'doctor: no blocking problems' : `doctor: ${fails} problem(s) to fix`)
  return fails === 0 ? 0 : 1
}
