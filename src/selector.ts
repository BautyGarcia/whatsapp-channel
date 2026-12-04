import readline from 'node:readline'
import { stdin, stdout } from 'node:process'
import { chatMatchesQuery } from './chat-directory.js'
import type { ChatRecord } from './types.js'

type Row =
  | { kind: 'header'; title: string }
  | { kind: 'chat'; number: number; chat: ChatRecord }

const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const CYAN = '\x1b[36m'
const RESET = '\x1b[0m'

export function chatTitle(chat: ChatRecord): string {
  if (chat.name?.trim()) return chat.name.trim()
  if (chat.phone) return `+${chat.phone}`
  if (chat.lid) return `LID ${chat.lid}`
  return chat.jid
}

export function chatDetail(chat: ChatRecord): string {
  if (chat.isGroup) return ''
  if (chat.phone && chat.name?.trim()) return `+${chat.phone}`
  if (!chat.phone && chat.lid && chat.name?.trim()) return `LID ${chat.lid}`
  return ''
}

function buildRows(chats: ChatRecord[], filter: string): Row[] {
  const visible = filter.trim() ? chats.filter((chat) => chatMatchesQuery(chat, filter)) : chats
  const groups = visible.filter((chat) => chat.isGroup)
  const direct = visible.filter((chat) => !chat.isGroup)
  const rows: Row[] = []
  let number = 1
  rows.push({ kind: 'header', title: `Grupos (${groups.length})` })
  for (const chat of groups) {
    rows.push({ kind: 'chat', number, chat })
    number += 1
  }
  rows.push({ kind: 'header', title: `Chats individuales (${direct.length})` })
  for (const chat of direct) {
    rows.push({ kind: 'chat', number, chat })
    number += 1
  }
  return rows
}

function selectable(rows: Row[]): number[] {
  const indexes: number[] = []
  rows.forEach((row, index) => {
    if (row.kind === 'chat') indexes.push(index)
  })
  return indexes
}

function render(rows: Row[], cursor: number, filter: string, width: number): string {
  const lines = [
    `${BOLD}Vincular un chat de WhatsApp${RESET}`,
    `${DIM}↑↓ mover   escribí para filtrar   enter elegir   esc cancelar${RESET}`,
    filter ? `${CYAN}Filtro:${RESET} ${filter}` : `${DIM}Filtro: (todos)${RESET}`,
    '',
  ]
  const selectableIndexes = selectable(rows)
  const windowSize = 18
  let start = 0
  if (selectableIndexes.length > windowSize) {
    const cursorPos = Math.max(0, selectableIndexes.indexOf(cursor))
    start = Math.max(0, cursorPos - Math.floor(windowSize / 2))
    start = Math.min(start, selectableIndexes.length - windowSize)
  }
  const shown = new Set(selectableIndexes.slice(start, start + windowSize))
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    if (row.kind === 'header') {
      lines.push(`${BOLD}${row.title}${RESET}`)
      if (row.title.startsWith('Grupos') && !rows.some((item) => item.kind === 'chat' && item.chat.isGroup)) {
        lines.push(`  ${DIM}(ninguno)${RESET}`)
      }
      if (row.title.startsWith('Chats individuales') && !rows.some((item) => item.kind === 'chat' && !item.chat.isGroup)) {
        lines.push(`  ${DIM}(ninguno)${RESET}`)
      }
      continue
    }
    if (!shown.has(index) && selectableIndexes.length > windowSize) continue
    const selected = index === cursor
    const pointer = selected ? `${CYAN}❯${RESET}` : ' '
    const detail = chatDetail(row.chat)
    const label = `${row.number}. ${chatTitle(row.chat)}`
    const pad = detail ? `  ${DIM}${detail}${RESET}` : ''
    const line = `  ${pointer} ${label}${pad}`
    lines.push(selected ? `${BOLD}${line}${RESET}` : line)
  }
  void width
  return lines.join('\n')
}

export function formatGroupedChats(chats: ChatRecord[]): string {
  const rows = buildRows(chats, '')
  const lines: string[] = []
  for (const row of rows) {
    if (row.kind === 'header') {
      lines.push(row.title)
      continue
    }
    const detail = chatDetail(row.chat)
    lines.push(`  ${row.number}. ${chatTitle(row.chat)}${detail ? `  ${detail}` : ''}`)
  }
  return lines.join('\n')
}

export function numberedChats(chats: ChatRecord[]): ChatRecord[] {
  return [...chats.filter((chat) => chat.isGroup), ...chats.filter((chat) => !chat.isGroup)]
}

export async function selectChat(chats: ChatRecord[], initialFilter = ''): Promise<ChatRecord | null> {
  if (!stdin.isTTY || !stdout.isTTY) return null
  readline.emitKeypressEvents(stdin)
  const wasRaw = stdin.isRaw
  stdin.setRawMode(true)
  stdin.resume()

  let filter = initialFilter
  let rows = buildRows(chats, filter)
  let cursor = selectable(rows)[0] ?? 0
  let painted = 0

  const paint = (): void => {
    if (painted > 0) stdout.write(`\x1b[${painted}A`)
    stdout.write('\x1b[0J')
    const text = render(rows, cursor, filter, stdout.columns ?? 80)
    stdout.write(`${text}\n`)
    painted = text.split('\n').length
  }

  stdout.write('\x1b[?25l')
  paint()

  return await new Promise((resolve) => {
    const finish = (value: ChatRecord | null): void => {
      stdin.off('keypress', onKey)
      if (!wasRaw) stdin.setRawMode(false)
      stdout.write('\x1b[?25h')
      resolve(value)
    }

    const move = (delta: number): void => {
      const indexes = selectable(rows)
      if (indexes.length === 0) return
      const current = indexes.indexOf(cursor)
      const next = current === -1 ? 0 : (current + delta + indexes.length) % indexes.length
      cursor = indexes[next]!
      paint()
    }

    const onKey = (str: string, key: readline.Key): void => {
      if (key.ctrl && key.name === 'c') {
        finish(null)
        return
      }
      if (key.name === 'escape') {
        finish(null)
        return
      }
      if (key.name === 'return') {
        const row = rows[cursor]
        finish(row?.kind === 'chat' ? row.chat : null)
        return
      }
      if (key.name === 'up') {
        move(-1)
        return
      }
      if (key.name === 'down') {
        move(1)
        return
      }
      if (key.name === 'backspace') {
        filter = filter.slice(0, -1)
        rows = buildRows(chats, filter)
        const indexes = selectable(rows)
        if (!indexes.includes(cursor)) cursor = indexes[0] ?? 0
        paint()
        return
      }
      if (str && !key.ctrl && !key.meta && str.length === 1 && str >= ' ') {
        filter += str
        rows = buildRows(chats, filter)
        const indexes = selectable(rows)
        cursor = indexes[0] ?? 0
        paint()
      }
    }

    stdin.on('keypress', onKey)
  })
}
