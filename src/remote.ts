import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from './config.js'
import { linksPath, projectConfigCacheDir, projectConfigCachePath, readProjectRegistry } from './paths.js'

/**
 * Remote mode plumbing: an SSH unix-socket forward kept alive by a launchd
 * LaunchAgent (macOS), so sessions on this computer reach a daemon on a VPS.
 */
export const TUNNEL_LABEL = 'com.whatsapp-channel.tunnel'

export function launchAgentPath(home = os.homedir()): string {
  return path.join(home, 'Library', 'LaunchAgents', `${TUNNEL_LABEL}.plist`)
}

export function tunnelArgs(host: string, localSocket: string, remoteSocket: string): string[] {
  return [
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StreamLocalBindUnlink=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-L', `${localSocket}:${remoteSocket}`,
    host,
  ]
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** KeepAlive restarts ssh whenever it exits: after sleep, a network change, or a VPS reboot. */
export function launchAgentPlist(sshPath: string, args: string[], logFile: string): string {
  const program = [sshPath, ...args].map((arg) => `    <string>${xml(arg)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${TUNNEL_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`
}

export function launchctl(args: string[]): { code: number; out: string } {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' })
  return { code: result.status ?? 1, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

export function launchDomain(): string {
  return `gui/${process.getuid?.() ?? 501}`
}

/** state/pid lines from "launchctl print". */
export function tunnelAgentState(): { loaded: boolean; state?: string; pid?: number; lastExit?: string } {
  const result = launchctl(['print', `${launchDomain()}/${TUNNEL_LABEL}`])
  if (result.code !== 0) return { loaded: false }
  const state = /\n\s*state = ([^\n]+)/.exec(result.out)?.[1]?.trim()
  const pid = Number(/\n\s*pid = (\d+)/.exec(result.out)?.[1] ?? NaN)
  const lastExit = /\n\s*last exit code = ([^\n]+)/.exec(result.out)?.[1]?.trim()
  return { loaded: true, state, pid: Number.isFinite(pid) ? pid : undefined, lastExit }
}

/**
 * Write the daemon-side copy of every registered project's links file into
 * <home>/project-configs, in the format the daemon keeps. Used before a
 * cutover so the remote daemon can route from its first second.
 */
export function exportProjectConfigs(home: string, now = new Date()): { cwd: string; links: number }[] {
  const out: { cwd: string; links: number }[] = []
  fs.mkdirSync(projectConfigCacheDir(home), { recursive: true, mode: 0o700 })
  for (const project of readProjectRegistry(home)) {
    const file = linksPath(project.cwd)
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    let links = 0
    try {
      links = loadConfig(project.cwd).links.length
    } catch {
      continue
    }
    fs.writeFileSync(
      projectConfigCachePath(home, project.cwd),
      JSON.stringify({ cwd: path.resolve(project.cwd), links: text, updatedAt: now.toISOString() }, null, 2) + '\n',
      { mode: 0o600 },
    )
    out.push({ cwd: project.cwd, links })
  }
  return out
}

/** Linux laptops: the same ssh forward kept alive by a systemd --user unit. */
export const TUNNEL_UNIT = 'whatsapp-channel-tunnel.service'

export function systemdUserUnitPath(home = os.homedir()): string {
  const base = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() ? process.env.XDG_CONFIG_HOME : path.join(home, '.config')
  return path.join(base, 'systemd', 'user', TUNNEL_UNIT)
}

function unitQuote(value: string): string {
  const escaped = value.split('\\').join('\\\\').split('"').join('\\"').split('%').join('%%')
  return '"' + escaped + '"'
}

export function systemdUserUnit(sshPath: string, args: string[], logFile: string): string {
  return `[Unit]
Description=SSH tunnel from this computer to the whatsapp-channel daemon on a server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${[sshPath, ...args].map(unitQuote).join(' ')}
Restart=always
RestartSec=5
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`
}

export function systemctlUser(args: string[]): { code: number; out: string } {
  const result = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' })
  return { code: result.status ?? 1, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

export function tunnelUnitState(): { loaded: boolean; state?: string } {
  const active = systemctlUser(['is-active', TUNNEL_UNIT])
  const enabled = systemctlUser(['is-enabled', TUNNEL_UNIT])
  return { loaded: active.code === 0 || enabled.code === 0, state: `${active.out || 'unknown'}, ${enabled.out || 'not enabled'}` }
}
