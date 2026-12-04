import { desktopNameFor, type NameBook } from './desktop-names.js'
import { isGroupJid } from './jid.js'
import type { LidIndex, SelfProfile } from './lid-map.js'
import type { ChatRecord } from './types.js'

function cleanName(name: string | null | undefined): string | null {
  if (!name) return null
  const trimmed = name.trim()
  return trimmed ? trimmed : null
}

function namesEqual(left: string | null, right: string | null): boolean {
  if (!left || !right) return false
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase()
}

export function isSelfChat(jid: string, index: LidIndex, self: SelfProfile): boolean {
  const phone = index.phoneUser(jid)
  const lid = index.lidUser(jid)
  if (self.phone && (phone === self.phone || lid === self.phone)) return true
  if (self.lid && (lid === self.lid || phone === self.lid)) return true
  return false
}

function pickName(rows: ChatRecord[], index: LidIndex, self: SelfProfile, book?: NameBook): string | null {
  const selfChat = rows.some((row) => isSelfChat(row.jid, index, self))
  const group = rows.some((row) => row.isGroup || isGroupJid(row.jid))
  if (!group && book) {
    for (const row of rows) {
      const desktop = desktopNameFor(row.jid, index, book)
      if (desktop && (selfChat || !namesEqual(desktop, self.name))) return desktop
    }
  }
  for (const row of rows) {
    const name = cleanName(row.name)
    if (!name) continue
    if (!group && !selfChat && namesEqual(name, self.name)) continue
    return name
  }
  return null
}

function latest(rows: ChatRecord[]): ChatRecord {
  return rows.reduce((best, row) => {
    if (row.lastMessageAt === null) return best
    if (best.lastMessageAt === null || row.lastMessageAt > best.lastMessageAt) return row
    return best
  })
}

function preferredJid(rows: ChatRecord[], index: LidIndex): string {
  if (rows.some((row) => row.isGroup || isGroupJid(row.jid))) {
    return rows.find((row) => row.isGroup || isGroupJid(row.jid))?.jid ?? rows[0].jid
  }
  for (const row of rows) {
    const phone = index.phoneUser(row.jid)
    if (phone) return `${phone}@s.whatsapp.net`
  }
  return rows[0].jid
}

export function chatMatchesQuery(chat: ChatRecord, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const fields = [chat.name, chat.jid, chat.phone ?? null, chat.lid ?? null]
  const hay = fields.filter((item): item is string => Boolean(item)).join(' ').toLowerCase()
  if (hay.includes(q)) return true
  const qDigits = q.replace(/\D/g, '')
  if (qDigits.length >= 3) {
    const digitHay = hay.replace(/\D/g, '')
    if (digitHay.includes(qDigits)) return true
  }
  return false
}

/**
 * Merge LID/phone duplicates, attach the phone number, and drop the account
 * owner's name when it was stored on somebody else's direct chat.
 */
export function presentChats(
  chats: ChatRecord[],
  index: LidIndex,
  self: SelfProfile,
  limit: number,
  query?: string,
  book?: NameBook,
): ChatRecord[] {
  index.reloadIfStale()
  const buckets = new Map<string, ChatRecord[]>()
  for (const chat of chats) {
    const key = index.identityKey(chat.jid, chat.isGroup)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(chat)
    else buckets.set(key, [chat])
  }

  const merged: ChatRecord[] = []
  for (const rows of buckets.values()) {
    const newest = latest(rows)
    const group = rows.some((row) => row.isGroup || isGroupJid(row.jid))
    const jid = preferredJid(rows, index)
    const phone = group ? null : index.phoneUser(jid) ?? rows.map((row) => index.phoneUser(row.jid)).find(Boolean) ?? null
    const lid = group ? null : index.lidUser(jid) ?? rows.map((row) => index.lidUser(row.jid)).find(Boolean) ?? null
    merged.push({
      jid,
      name: pickName(rows, index, self, book),
      isGroup: group,
      lastMessageAt: newest.lastMessageAt,
      preview: newest.preview ?? rows.find((row) => row.preview)?.preview ?? null,
      phone,
      lid,
    })
  }

  merged.sort((a, b) => {
    if (a.lastMessageAt === null && b.lastMessageAt === null) {
      return (a.name ?? a.phone ?? a.jid).localeCompare(b.name ?? b.phone ?? b.jid)
    }
    if (a.lastMessageAt === null) return 1
    if (b.lastMessageAt === null) return -1
    return b.lastMessageAt - a.lastMessageAt
  })

  const filtered = query?.trim() ? merged.filter((chat) => chatMatchesQuery(chat, query)) : merged
  const bounded = Math.min(Math.max(limit, 1), 1000)
  return filtered.slice(0, bounded)
}
