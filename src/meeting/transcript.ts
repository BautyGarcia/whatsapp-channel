/**
 * Pure transcript logic for `whatsapp-channel meeting`: echo removal,
 * interleaving the two tracks by VAD time, and the Markdown/JSON output.
 * The transcriber (native/meeting-transcriber) only produces raw segments.
 */

export type Track = 'mic' | 'other'

export type RawSegment = {
  track: Track
  /** Seconds from the start of the shared timeline (VAD, not the model). */
  start: number
  end: number
  text: string
  /** dBFS of each track during this segment, when the transcriber measured it. */
  rms?: Partial<Record<Track, number>>
}

export type Segment = RawSegment & {
  /** Dropped as speaker bleed of the other track into the mic. */
  echo?: boolean
  /** Kept, but it may be bleed. */
  possibleEcho?: boolean
  /** Overlaps in time with the other speaker. */
  overlap?: boolean
}

export type TranscriberOutput = {
  version: number
  model: string | null
  language: string
  durationSeconds: number
  startedAt?: string | null
  devices?: Partial<Record<Track, string | null>>
  segments: RawSegment[]
  stats?: Record<string, number>
}

export type Labels = { mic: string; other: string }
export const DEFAULT_LABELS: Labels = { mic: 'Vos', other: 'Cliente' }

// ------------------------------------------------------------------ text similarity

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function trigrams(text: string): Set<string> {
  const flat = ` ${normalizeText(text)} `
  const out = new Set<string>()
  for (let i = 0; i + 3 <= flat.length; i += 1) out.add(flat.slice(i, i + 3))
  return out
}

/** Share of `part`'s character trigrams that also appear in `whole` (0..1). */
export function containment(part: string, whole: string): number {
  const a = trigrams(part)
  if (a.size === 0) return 0
  const b = trigrams(whole)
  let hit = 0
  for (const gram of a) if (b.has(gram)) hit += 1
  return hit / a.size
}

function overlapSeconds(a: { start: number; end: number }, b: { start: number; end: number }): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))
}

// ------------------------------------------------------------------ echo removal

export type EchoOptions = {
  /** Text containment at or above which an overlapping mic segment is dropped. */
  dropAt?: number
  /** Lower containment needed when the energy also says "echo". */
  dropWithEnergyAt?: number
  /** Containment from which a kept segment is marked as possible echo. */
  flagAt?: number
  /** Mic this many dB quieter than the other track during the segment looks like bleed. */
  energyMarginDb?: number
  /** Time slack when matching segments, seconds. */
  toleranceSec?: number
  /** A mic segment with more than this many seconds outside the other side's speech is never dropped, only flagged. */
  maxExtraSec?: number
}

/**
 * Drops mic segments that repeat what the other side said at the same time
 * (their voice coming out of the speakers into the mic). The transcriber
 * already gates most bleed by energy before VAD; this catches what is left.
 * It errs on the side of keeping: a mic segment that also runs well past the
 * other side's speech may hold the user's own words, so it is only flagged.
 */
export function dedupeEcho(segments: RawSegment[], options: EchoOptions = {}): Segment[] {
  const dropAt = options.dropAt ?? 0.6
  const dropWithEnergyAt = options.dropWithEnergyAt ?? 0.4
  const flagAt = options.flagAt ?? 0.35
  const margin = options.energyMarginDb ?? 10
  const tolerance = options.toleranceSec ?? 0.5
  const maxExtra = options.maxExtraSec ?? 1.5
  const others = segments.filter((s) => s.track === 'other')
  return segments.map((segment) => {
    if (segment.track !== 'mic' || !segment.text.trim()) return { ...segment }
    const overlapping = others.filter((other) => {
      const shared = overlapSeconds(segment, { start: other.start - tolerance, end: other.end + tolerance })
      const shorter = Math.min(segment.end - segment.start, other.end - other.start) || 1
      return shared / shorter >= 0.5
    })
    if (overlapping.length === 0) return { ...segment }
    const score = containment(segment.text, overlapping.map((o) => o.text).join(' '))
    const covered = overlapping.reduce((sum, o) => sum + overlapSeconds(segment, { start: o.start - tolerance, end: o.end + tolerance }), 0)
    const extra = segment.end - segment.start - Math.min(covered, segment.end - segment.start)
    const mic = segment.rms?.mic
    const far = segment.rms?.other
    const energyEcho = typeof mic === 'number' && typeof far === 'number' && far - mic >= margin
    if (extra <= maxExtra && (score >= dropAt || (energyEcho && score >= dropWithEnergyAt))) return { ...segment, echo: true }
    if (score >= flagAt) return { ...segment, possibleEcho: true }
    return { ...segment }
  })
}

// ------------------------------------------------------------------ interleaving

/**
 * Orders both tracks on the shared timeline and marks cross-speaker overlaps.
 * Echo-dropped segments are removed. VAD pads each segment by ~0.15 s, so a
 * quick turn change can touch the next one; only 0.6 s or more counts.
 */
export function interleave(segments: Segment[], minOverlapSec = 0.6): Segment[] {
  const kept = segments.filter((s) => !s.echo && s.text.trim()).map((s) => ({ ...s, overlap: false }))
  kept.sort((a, b) => a.start - b.start || (a.track === b.track ? 0 : a.track === 'other' ? -1 : 1))
  for (let i = 0; i < kept.length; i += 1) {
    for (let j = i + 1; j < kept.length && kept[j].start < kept[i].end; j += 1) {
      if (kept[j].track === kept[i].track) continue
      if (overlapSeconds(kept[i], kept[j]) >= minOverlapSec) {
        kept[i].overlap = true
        kept[j].overlap = true
      }
    }
  }
  return kept
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

export function dialogueLines(segments: Segment[], labels: Labels = DEFAULT_LABELS): string[] {
  return segments.map((s) => {
    const marks = [s.overlap ? '(superpuesto)' : '', s.possibleEcho ? '(posible eco)' : ''].filter(Boolean).join(' ')
    const text = s.text.replace(/\s+/g, ' ').trim()
    return `[${formatClock(s.start)}] ${labels[s.track]}: ${text}${marks ? ` ${marks}` : ''}`
  })
}

// ------------------------------------------------------------------ files

const ART = 'America/Buenos_Aires'

function artParts(date: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ART, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'long',
  }).formatToParts(date)
  const out: Record<string, string> = {}
  for (const p of parts) out[p.type] = p.value
  if (out.hour === '24') out.hour = '00'
  return out
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

/** YYYY-MM-DD-HHMM[-title] in Argentina time. */
export function meetingBaseName(date: Date, title?: string): string {
  const p = artParts(date)
  const slug = title ? slugify(title) : ''
  return `${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}${slug ? `-${slug}` : ''}`
}

export function formatDuration(seconds: number): string {
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h} h ${m} min`
  if (m > 0) return `${m} min ${s} s`
  return `${s} s`
}

export function formatArtDate(date: Date): string {
  const text = new Intl.DateTimeFormat('es-AR', {
    timeZone: ART, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
  return `${text} (hora de Argentina)`
}

export const MODEL_NAMES: Record<string, string> = {
  'MarkusKaemmerer/Voxtral-Small-24B-2507-4bit-dense-encoder': 'Voxtral Small 24B (4 bits, MLX)',
  'mzbac/voxtral-mini-3b-4bit-mixed': 'Voxtral Mini 3B (4 bits, MLX)',
}

export type RenderInput = {
  title?: string
  startedAt: Date
  durationSeconds: number
  devices: Partial<Record<Track, string | null>>
  model: string | null
  labels: Labels
  segments: Segment[]
  audioDir?: string
}

export function renderMarkdown(input: RenderInput): string {
  const lines = interleave(input.segments)
  const dropped = input.segments.filter((s) => s.echo).length
  const header = [
    `# Reunión${input.title ? `: ${input.title}` : ''}`,
    '',
    `- Fecha: ${formatArtDate(input.startedAt)}`,
    `- Duración: ${formatDuration(input.durationSeconds)}`,
    `- ${input.labels.mic} (micrófono): ${input.devices.mic ?? 'desconocido'}`,
    `- ${input.labels.other} (otro lado): ${input.devices.other ?? 'desconocido'}`,
    `- Modelo: ${input.model ? MODEL_NAMES[input.model] ?? input.model : 'ninguno'}, español, transcripción automática sin corregir`,
    ...(input.audioDir ? [`- Audio: ${input.audioDir}`] : []),
    `- Marcas: (superpuesto) = hablaron a la vez; (posible eco) = puede ser la voz del otro lado filtrada al micrófono.${dropped ? ` Se descartaron ${dropped} fragmentos del micrófono por eco.` : ''}`,
    '',
    '## Diálogo',
    '',
  ]
  const body = lines.length ? dialogueLines(lines, input.labels) : ['(No se detectó habla.)']
  return [...header, ...body.flatMap((l) => [l, '']).slice(0, -1), ''].join('\n')
}

export function buildMeetingJson(input: RenderInput & { stats?: Record<string, number> }): Record<string, unknown> {
  return {
    version: 1,
    title: input.title ?? null,
    startedAt: input.startedAt.toISOString(),
    durationSeconds: input.durationSeconds,
    model: input.model,
    labels: input.labels,
    devices: input.devices,
    audioDir: input.audioDir ?? null,
    stats: input.stats ?? {},
    segments: input.segments,
  }
}
