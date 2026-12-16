/**
 * `whatsapp-channel meeting`: record a call, transcribe it locally, and leave
 * the transcript in <project>/meetings/ for the project's Claude session.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { LINKS_FILENAME, readChannelFileConfig, writeChannelFileConfig, type MeetingConfig } from '../paths.js'
import { MEETINGS_DIRNAME } from './announce.js'
import {
  ensureRecorder, ensureVenv, listDevices, MeetingSetupError, MODELS, resolveModel, runTranscriber,
  type DeviceList, type TranscriberEvent,
} from './runtime.js'
import {
  buildMeetingJson, dedupeEcho, DEFAULT_LABELS, formatClock, formatDuration, interleave, meetingBaseName, MODEL_NAMES,
  renderMarkdown, type Labels, type TranscriberOutput,
} from './transcript.js'

export type MeetingArgs = {
  title?: string
  setup: boolean
  model?: string
  process?: string
  devices: boolean
}

export function parseMeetingArgs(args: string[]): MeetingArgs {
  const value = (name: string): string | undefined => {
    const i = args.indexOf(name)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined
  }
  return {
    title: value('--title'),
    setup: args.includes('--setup'),
    model: value('--model'),
    process: args[0] === 'process' ? args[1] : value('--process'),
    devices: args[0] === 'devices',
  }
}

// ------------------------------------------------------------------ output

/** Adds `meetings/` to .git/info/exclude when cwd is a git work tree. Returns true when it added it. */
export function excludeMeetingsFromGit(cwd: string): boolean {
  const gitDir = path.join(cwd, '.git')
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return false
  const file = path.join(gitDir, 'info', 'exclude')
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  if (current.split('\n').some((line) => line.trim() === `/${MEETINGS_DIRNAME}/` || line.trim() === `${MEETINGS_DIRNAME}/`)) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}# whatsapp-channel meeting transcripts\n/${MEETINGS_DIRNAME}/\n`)
  return true
}

function writeAtomic(file: string, data: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

export type WriteResult = { markdown: string; json: string; gitExcluded: boolean; lines: number; dropped: number }

/** Echo removal, interleaving and the two output files. The .json goes first; the .md (what the MCP watches) last. */
export function writeTranscript(options: {
  cwd: string
  base: string
  raw: TranscriberOutput
  title?: string
  labels?: Labels
  audioDir?: string
  startedAt?: Date
}): WriteResult {
  const labels = options.labels ?? DEFAULT_LABELS
  const segments = dedupeEcho(options.raw.segments)
  const startedAt = options.startedAt ?? (options.raw.startedAt ? new Date(options.raw.startedAt) : new Date())
  const input = {
    title: options.title,
    startedAt,
    durationSeconds: options.raw.durationSeconds,
    devices: options.raw.devices ?? {},
    model: options.raw.model,
    labels,
    segments,
    audioDir: options.audioDir,
  }
  const dir = path.join(options.cwd, MEETINGS_DIRNAME)
  fs.mkdirSync(dir, { recursive: true })
  const gitExcluded = excludeMeetingsFromGit(options.cwd)
  const json = path.join(dir, `${options.base}.json`)
  const markdown = path.join(dir, `${options.base}.md`)
  writeAtomic(json, JSON.stringify(buildMeetingJson({ ...input, stats: options.raw.stats }), null, 2) + '\n')
  writeAtomic(markdown, renderMarkdown(input))
  return { markdown, json, gitExcluded, lines: interleave(segments).length, dropped: segments.filter((s) => s.echo).length }
}

// ------------------------------------------------------------------ setup

const KNOWN_APPS: { bundleId: string; name: string }[] = [
  { bundleId: 'net.whatsapp.WhatsApp', name: 'WhatsApp' },
  { bundleId: 'com.google.Chrome', name: 'Google Chrome (Meet)' },
  { bundleId: 'us.zoom.xos', name: 'zoom.us' },
  { bundleId: 'company.thebrowser.Browser', name: 'Arc' },
  { bundleId: 'com.apple.Safari', name: 'Safari' },
  { bundleId: 'com.microsoft.teams2', name: 'Microsoft Teams' },
]

type Choice = { label: string; value: string; name: string }

export function otherSourceChoices(devices: DeviceList): Choice[] {
  const choices: Choice[] = []
  if (devices.tapsSupported) {
    choices.push({ label: 'Todo el audio de la Mac (recomendado: sirve para Meet, WhatsApp, Zoom...)', value: 'system', name: 'Audio del sistema' })
    const running = new Map(devices.processes.filter((p) => p.bundleId).map((p) => [p.bundleId, p]))
    for (const app of KNOWN_APPS) {
      const open = [...running.keys()].some((id) => id === app.bundleId || id.startsWith(`${app.bundleId}.`))
      choices.push({ label: `Solo ${app.name}${open ? '' : ' (no está abierta ahora)'}`, value: `app:${app.bundleId}`, name: app.name })
    }
  }
  for (const input of devices.inputs) {
    choices.push({ label: `Dispositivo de entrada: ${input.name}`, value: `device:${input.uid}`, name: input.name })
  }
  return choices
}

async function ask(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())))
}

async function pick(rl: readline.Interface, title: string, choices: Choice[], defaultIndex: number): Promise<Choice> {
  console.log(`\n${title}`)
  choices.forEach((choice, i) => console.log(`  ${i + 1}) ${choice.label}${i === defaultIndex ? '  [por defecto]' : ''}`))
  for (;;) {
    const answer = await ask(rl, `Elegí un número [${defaultIndex + 1}]: `)
    if (!answer) return choices[defaultIndex]
    const n = Number(answer)
    if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1]
    console.log('Número inválido.')
  }
}

async function runSetup(home: string, bin: string, current?: MeetingConfig): Promise<MeetingConfig> {
  const devices = listDevices(bin)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const mics: Choice[] = devices.inputs.map((input) => ({ label: `${input.name}${input.isDefault ? ' (entrada actual del sistema)' : ''}`, value: input.uid, name: input.name }))
    if (mics.length === 0) throw new MeetingSetupError('No audio input devices found.')
    const micDefault = Math.max(0, mics.findIndex((m) => m.value === current?.mic?.uid) >= 0 ? mics.findIndex((m) => m.value === current?.mic?.uid) : devices.inputs.findIndex((d) => d.isDefault))
    const mic = await pick(rl, '¿Qué micrófono usás vos?', mics, micDefault)
    const others = otherSourceChoices(devices).filter((c) => c.value !== `device:${mic.value}`)
    const otherDefault = Math.max(0, others.findIndex((c) => c.value === current?.other?.source))
    if (!devices.tapsSupported) console.log('\nEsta versión de macOS no permite capturar el audio del sistema (hace falta 14.4+). Usá un dispositivo como BlackHole.')
    const other = await pick(rl, '¿De dónde sale la voz de la otra persona?', others, otherDefault)
    const config: MeetingConfig = {
      mic: { uid: mic.value, name: mic.name },
      other: { source: other.value, name: other.name },
      labels: current?.labels ?? DEFAULT_LABELS,
      model: current?.model ?? 'small',
    }
    const file = readChannelFileConfig(home) ?? {}
    writeChannelFileConfig(home, { ...file, meeting: config })
    console.log(`\nGuardado en ${path.join(home, 'config.json')} (sección "meeting"). Cambialo cuando quieras con --setup.`)
    return config
  } finally {
    rl.close()
  }
}

// ------------------------------------------------------------------ record

function meter(db: number): string {
  const bars = Math.max(0, Math.min(10, Math.round((db + 60) / 6)))
  return '▮'.repeat(bars) + '▯'.repeat(10 - bars)
}

type RecorderEvent = { type: string; [key: string]: unknown }

async function record(bin: string, config: MeetingConfig, audioDir: string): Promise<{ durationSeconds: number }> {
  fs.mkdirSync(audioDir, { recursive: true })
  const child = spawn(bin, ['record', '--mic', config.mic.uid, '--other', config.other.source, '--out', audioDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const labels = config.labels ?? DEFAULT_LABELS
  let started = false
  let result: { durationSeconds: number } | null = null
  let failure: string | null = null
  const tty = process.stdout.isTTY
  const status = (line: string) => {
    if (tty) process.stdout.write(`\r\x1b[2K${line}`)
  }
  readline.createInterface({ input: child.stdout! }).on('line', (line) => {
    let event: RecorderEvent
    try {
      event = JSON.parse(line) as RecorderEvent
    } catch {
      return
    }
    if (event.type === 'started') {
      started = true
      console.log(`Grabando. ${labels.mic}: ${event.mic} · ${labels.other}: ${event.other}`)
      console.log('Apretá Enter (o Ctrl+C) para cortar.\n')
    } else if (event.type === 'level') {
      status(`● ${formatClock(Number(event.elapsed))}  ${labels.mic} ${meter(Number(event.mic))}  ${labels.other} ${meter(Number(event.other))}`)
    } else if (event.type === 'warning') {
      if (tty) process.stdout.write('\n')
      console.warn(`Aviso: ${event.message}`)
    } else if (event.type === 'error') {
      failure = String(event.message)
    } else if (event.type === 'stopped') {
      result = { durationSeconds: Number(event.durationSeconds) }
      if (tty) process.stdout.write('\n')
    }
  })
  const stop = () => {
    if (!child.killed && child.exitCode === null) child.stdin!.write('stop\n')
  }
  // Ctrl+C also reaches the helper (same process group); keep Node alive to process the audio.
  const onSigint = () => stop()
  process.on('SIGINT', onSigint)
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', stop)
  try {
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', () => resolve())
    })
  } finally {
    process.off('SIGINT', onSigint)
    rl.close()
  }
  if (failure) throw new MeetingSetupError(failure)
  if (!started || !result) throw new MeetingSetupError('The recorder stopped before it started recording.')
  return result
}

// ------------------------------------------------------------------ process

export async function processRecording(options: {
  cwd: string
  home: string
  audioDir: string
  base: string
  title?: string
  model: string
  labels?: Labels
  transcribe?: (out: string) => Promise<TranscriberOutput>
}): Promise<WriteResult> {
  const out = path.join(options.audioDir, 'segments.json')
  const transcribe = options.transcribe ?? (async (file: string) => {
    const python = ensureVenv(options.home)
    console.log(`Transcribiendo con ${MODEL_NAMES[options.model] ?? options.model}. Puede tardar; la compu sigue usable.`)
    let lastStage = ''
    return runTranscriber({
      python, dir: options.audioDir, out: file, model: options.model, cache: path.join(options.home, 'models'),
      onEvent: (event: TranscriberEvent) => {
        if (event.type !== 'progress') return
        if (event.stage === 'transcribe' && process.stdout.isTTY) {
          process.stdout.write(`\r\x1b[2KTranscribiendo fragmento ${Number(event.done)}/${Number(event.total)}`)
          if (event.done === event.total) process.stdout.write('\n')
          return
        }
        if (event.stage === lastStage) return
        lastStage = String(event.stage)
        if (event.stage === 'vad') console.log(`Detectando quién habla y cuándo (${formatDuration(Number(event.duration))} de audio)...`)
        if (event.stage === 'download_model') console.log(`Descargando el modelo (${(Number(event.bytes) / 1e9).toFixed(1)} GB, solo la primera vez)...`)
        if (event.stage === 'load_model') console.log('Cargando el modelo...')
      },
    })
  })
  const raw = await transcribe(out)
  return writeTranscript({ cwd: options.cwd, base: options.base, raw, title: options.title, labels: options.labels, audioDir: options.audioDir })
}

function readMetaStart(audioDir: string): Date | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(audioDir, 'meta.json'), 'utf8')) as { startedAt?: string }
    return meta.startedAt ? new Date(meta.startedAt) : null
  } catch {
    return null
  }
}

export async function runMeeting(argv: string[], options: { cwd: string; home: string }): Promise<void> {
  const args = parseMeetingArgs(argv)
  const { cwd, home } = options
  const file = readChannelFileConfig(home) ?? {}
  let config = file.meeting
  const model = resolveModel(args.model ?? config?.model)

  if (args.process) {
    const audioDir = path.resolve(args.process)
    const startedAt = readMetaStart(audioDir) ?? new Date()
    const base = meetingBaseName(startedAt, args.title)
    const result = await processRecording({ cwd, home, audioDir, base, title: args.title, model, labels: config?.labels })
    report(result, cwd)
    return
  }

  const bin = ensureRecorder(home)
  if (args.devices) {
    console.log(JSON.stringify(listDevices(bin), null, 2))
    return
  }
  if (!fs.existsSync(path.join(cwd, LINKS_FILENAME))) {
    console.warn(`Aviso: ${cwd} no tiene ${LINKS_FILENAME}. La transcripción queda en ./${MEETINGS_DIRNAME}/ igual; la sesión de Claude que abras acá la va a recibir.`)
  }
  if (!config || args.setup) {
    config = await runSetup(home, bin, config)
    if (args.setup) {
      const again = readline.createInterface({ input: process.stdin, output: process.stdout })
      const answer = await new Promise<string>((resolve) => again.question('\n¿Grabar ahora? [s/N]: ', resolve))
      again.close()
      if (!/^s/i.test(answer.trim())) return
    }
  }

  const startedAt = new Date()
  const base = meetingBaseName(startedAt, args.title)
  const audioDir = path.join(home, 'meetings', base)
  console.log('Recordá avisarle a la otra persona que estás grabando.')
  const { durationSeconds } = await record(bin, config, audioDir)
  console.log(`Grabación terminada (${formatDuration(durationSeconds)}). Audio en ${audioDir}`)
  try {
    const result = await processRecording({ cwd, home, audioDir, base, title: args.title, model, labels: config.labels })
    report(result, cwd)
  } catch (error) {
    console.error(`\nNo se pudo transcribir: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`El audio quedó guardado. Reintentá con: whatsapp-channel meeting process "${audioDir}"${args.title ? ` --title "${args.title}"` : ''}`)
    process.exitCode = 1
  }
}

function report(result: WriteResult, cwd: string): void {
  console.log(`\nTranscripción: ${path.relative(cwd, result.markdown)} (${result.lines} intervenciones${result.dropped ? `, ${result.dropped} ecos descartados` : ''})`)
  if (result.gitExcluded) console.log(`Agregué /${MEETINGS_DIRNAME}/ a .git/info/exclude para que no se suba al repo.`)
  console.log('La sesión de Claude de este proyecto la recibe sola (si no hay ninguna abierta, la próxima que abras).')
}

export { MODELS }
