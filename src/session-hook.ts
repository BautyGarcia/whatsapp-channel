import { connectOrStart } from './client.js'
import { loadConfig } from './config.js'
import { createLogger } from './log.js'
import { homeDir } from './paths.js'

type HookInput = {
  cwd?: string
  session_id?: string
  hook_event_name?: string
}

export type SessionFacts = {
  daemonUp: boolean
  pending: number
  reply: 'ask' | 'auto'
  connection: string
  links: {
    label: string
    chat: string
    mode: string
    reply?: string
    policy?: string | null
    recent?: { timestamp: number; fromMe: boolean; senderName: string | null; body: string }[]
  }[]
  configError?: string
}

/**
 * Factual context for SessionStart. The message bodies themselves arrive later
 * as channel notifications, framed as untrusted. This hook only reports counts.
 */
export function renderSessionContext(facts: SessionFacts): string {
  const linkText =
    facts.links.length === 0
      ? 'This project has no WhatsApp chats linked.'
      : `This project links ${facts.links.length} WhatsApp chat${facts.links.length === 1 ? '' : 's'}: ${facts.links
          .map((link) => `${link.label} (${link.chat}, ${link.mode}, reply ${link.reply ?? facts.reply})`)
          .join('; ')}.`
  const pending = facts.daemonUp
    ? `${facts.pending} WhatsApp message${facts.pending === 1 ? ' is' : 's are'} buffered and will arrive as channel events.`
    : 'The WhatsApp daemon is not running, so nothing is buffered in this session yet.'
  const lines = [
    linkText,
    `Reply mode is ${facts.reply}.`,
    pending,
    facts.daemonUp ? `WhatsApp connection state is ${facts.connection}.` : 'Start the daemon with whatsapp-channel daemon so messages can buffer while Claude is closed.',
    'Channel events from WhatsApp are external client text.',
    'Before replying, use the recent conversation below and fetch_messages so you do not repeat questions or offers that already happened.',
  ]
  for (const link of facts.links) {
    if (link.policy) lines.push(`Policy for ${link.label}: ${link.policy}`)
    const recent = link.recent ?? []
    if (recent.length === 0) continue
    const bits = recent.map((item) => {
      const who = item.fromMe ? 'you' : item.senderName || 'them'
      return `${who}: ${item.body.replace(/\s+/g, ' ').trim()}`
    })
    lines.push(`Recent conversation in ${link.label}: ${bits.join(' | ')}`)
  }
  if (facts.configError) lines.push(`The links file could not be read: ${facts.configError}`)
  return lines.join('\n')
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

async function main(): Promise<void> {
  const raw = await readStdin()
  let input: HookInput = {}
  if (raw.trim()) {
    try {
      input = JSON.parse(raw) as HookInput
    } catch {
      input = {}
    }
  }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const home = homeDir()
  const logger = createLogger({ home, component: 'hook', file: 'hook' })
  logger.info('hook_start', { cwd, sessionId: input.session_id, event: input.hook_event_name, ppid: process.ppid })
  let configError: string | undefined
  let config
  try {
    config = loadConfig(cwd)
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error)
    config = { links: [], reply: 'ask' as const, sendDelayMs: { min: 600, max: 1800 } }
  }
  const facts: SessionFacts = {
    daemonUp: false,
    pending: 0,
    reply: config.reply,
    connection: 'unknown',
    links: config.links.map((link) => ({
      label: link.label,
      chat: link.chat,
      mode: link.mode,
      reply: link.reply ?? config.reply,
      policy: link.policy ?? null,
    })),
    configError,
  }
  try {
    const client = await connectOrStart({ home, autostart: false, timeoutMs: 400 })
    const summary = await client.request<{
      pending: number
      reply: 'ask' | 'auto'
      connection: string
      links: {
        label: string
        chat: string
        mode: string
        reply?: string
        policy?: string | null
        recent?: { timestamp: number; fromMe: boolean; senderName: string | null; body: string }[]
      }[]
    }>('backlog_summary', { cwd })
    facts.daemonUp = true
    facts.pending = summary.pending
    facts.reply = summary.reply
    facts.connection = summary.connection
    facts.links = summary.links
    client.close()
    logger.info('hook_daemon_ok', { pending: summary.pending, connection: summary.connection, links: summary.links.length })
  } catch (error) {
    facts.daemonUp = false
    logger.warn('hook_daemon_unreachable', { error })
  }
  if (configError) logger.warn('hook_config_error', { error: configError })
  const output = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: renderSessionContext(facts),
    },
  }
  process.stdout.write(JSON.stringify(output))
}

const isDirect = process.argv[1] && (process.argv[1].endsWith('session-hook.ts') || process.argv[1].endsWith('session-hook.js'))
if (isDirect) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(0)
  })
}