/**
 * Native pieces of `whatsapp-channel meeting`: the Swift capture helper
 * (compiled on first use and cached in <home>/bin) and the Python transcriber
 * (an isolated uv venv in <home>/meeting-venv).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { TranscriberOutput } from './transcript.js'

export const MODELS: Record<string, string> = {
  small: 'MarkusKaemmerer/Voxtral-Small-24B-2507-4bit-dense-encoder',
  mini: 'mzbac/voxtral-mini-3b-4bit-mixed',
}

export function resolveModel(name: string | undefined): string {
  if (!name) return MODELS.small
  return MODELS[name] ?? name
}

export function packageRoot(): string {
  return path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
}

export function recorderSource(): string {
  return path.join(packageRoot(), 'native', 'meeting-recorder', 'main.swift')
}

export function transcriberScript(): string {
  return path.join(packageRoot(), 'native', 'meeting-transcriber', 'transcribe.py')
}

export function requirementsFile(): string {
  return path.join(packageRoot(), 'native', 'meeting-transcriber', 'requirements.txt')
}

function sha(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export class MeetingSetupError extends Error {}

/** Compiles the Swift helper when missing or when its source changed. Returns the binary path. */
export function ensureRecorder(home: string, log: (line: string) => void = console.error): string {
  if (process.platform !== 'darwin') throw new MeetingSetupError('Recording meetings needs macOS (Core Audio).')
  const source = recorderSource()
  const binDir = path.join(home, 'bin')
  const bin = path.join(binDir, 'meeting-recorder')
  const stamp = `${bin}.sha256`
  const hash = sha(source)
  if (fs.existsSync(bin) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === hash) return bin
  const swiftc = spawnSync('xcrun', ['--find', 'swiftc'], { encoding: 'utf8' })
  if (swiftc.status !== 0) {
    throw new MeetingSetupError('The Swift compiler is missing. Install the Xcode Command Line Tools with `xcode-select --install` and run the command again.')
  }
  fs.mkdirSync(binDir, { recursive: true })
  log('Compilando el grabador de audio (solo la primera vez)...')
  const tmp = `${bin}.${process.pid}.tmp`
  const built = spawnSync('xcrun', ['swiftc', '-O', '-swift-version', '5', source, '-o', tmp], { encoding: 'utf8' })
  if (built.status !== 0) {
    fs.rmSync(tmp, { force: true })
    throw new MeetingSetupError(`Could not compile ${source}:\n${built.stderr || built.stdout}`)
  }
  fs.renameSync(tmp, bin)
  fs.writeFileSync(stamp, hash + '\n')
  return bin
}

export type AudioInput = { uid: string; name: string; channels: number; sampleRate: number; isDefault: boolean }
export type AudioProcessInfo = { pid: number; bundleId: string; name: string; playingAudio: boolean }
export type DeviceList = { inputs: AudioInput[]; processes: AudioProcessInfo[]; tapsSupported: boolean; defaultOutput: string; micPermission: string }

export function listDevices(bin: string): DeviceList {
  const result = spawnSync(bin, ['list-devices'], { encoding: 'utf8' })
  if (result.status !== 0) throw new MeetingSetupError(`meeting-recorder list-devices failed: ${result.stderr || result.stdout}`)
  return JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}') as DeviceList
}

export function findUv(): string | null {
  const candidates = [
    process.env.UV,
    ...(process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'uv')),
    path.join(os.homedir(), '.local', 'bin', 'uv'),
    path.join(os.homedir(), '.cargo', 'bin', 'uv'),
    '/opt/homebrew/bin/uv',
  ]
  for (const candidate of candidates) if (candidate && fs.existsSync(candidate)) return candidate
  return null
}

export function venvDir(home: string): string {
  return path.join(home, 'meeting-venv')
}

/** Creates or updates the transcriber venv. Returns its python. */
export function ensureVenv(home: string, log: (line: string) => void = console.error): string {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new MeetingSetupError('Local transcription uses MLX and needs a Mac with Apple Silicon (M1 or newer).')
  }
  const dir = venvDir(home)
  const python = path.join(dir, 'bin', 'python')
  const stamp = path.join(dir, '.requirements.sha256')
  const hash = sha(requirementsFile())
  if (fs.existsSync(python) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === hash) return python
  const uv = findUv()
  if (!uv) throw new MeetingSetupError('uv is needed to create the transcription environment. Install it with `curl -LsSf https://astral.sh/uv/install.sh | sh` (or `brew install uv`) and run the command again.')
  log(`Preparando el entorno de transcripción en ${dir} (solo la primera vez)...`)
  if (!fs.existsSync(python)) {
    const created = spawnSync(uv, ['venv', '--python', '3.12', dir], { stdio: 'inherit' })
    if (created.status !== 0) throw new MeetingSetupError('uv venv failed.')
  }
  const installed = spawnSync(uv, ['pip', 'install', '--python', python, '-r', requirementsFile()], { stdio: 'inherit' })
  if (installed.status !== 0) throw new MeetingSetupError('Installing the transcription packages failed (see above).')
  fs.writeFileSync(stamp, hash + '\n')
  return python
}

export type TranscriberEvent = { type: string; [key: string]: unknown }

export type TranscribeOptions = {
  python: string
  dir: string
  out: string
  model: string
  language?: string
  cache: string
  onEvent?: (event: TranscriberEvent) => void
}

/** Runs transcribe.py; stderr (download progress bars) goes straight to the terminal. */
export function runTranscriber(options: TranscribeOptions): Promise<TranscriberOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.python, [
      transcriberScript(), '--dir', options.dir, '--out', options.out, '--model', options.model,
      '--language', options.language ?? 'es', '--cache', options.cache,
    ], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false' } })
    let lastError: string | null = null
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const event = JSON.parse(line) as TranscriberEvent
        if (event.type === 'error') lastError = String(event.message ?? event.code)
        options.onEvent?.(event)
      } catch {
        // non-JSON output from a library; ignore
      }
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new MeetingSetupError(lastError ?? `transcriber exited with code ${code}`))
      try {
        resolve(JSON.parse(fs.readFileSync(options.out, 'utf8')) as TranscriberOutput)
      } catch (error) {
        reject(error)
      }
    })
  })
}
