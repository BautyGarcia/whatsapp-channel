import fs from 'node:fs'
import path from 'node:path'
import { chatMatches, isGroupJid, userPart } from './jid.js'

const PREFIX = 'lid-mapping-'
const REVERSE = '_reverse'

export type SelfProfile = {
  name: string | null
  phone: string | null
  lid: string | null
}

export type SameChat = (left: string, right: string) => boolean

/** Strip a device suffix (`user:12`) from the local part of a JID. */
export function bareUser(jid: string): string {
  const user = userPart(jid.trim())
  const colon = user.indexOf(':')
  return colon === -1 ? user : user.slice(0, colon)
}

function domainOf(jid: string): string {
  const trimmed = jid.trim()
  const at = trimmed.indexOf('@')
  return at === -1 ? '' : trimmed.slice(at + 1).toLowerCase()
}

function readJsonString(file: string): string | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    return typeof value === 'string' && value.trim() ? bareUser(value) : null
  } catch {
    return null
  }
}

/**
 * WhatsApp stores many direct chats as a LID (`123@lid`) and separately as a
 * phone JID (`54911...@s.whatsapp.net`). Baileys keeps the pairing in
 * `auth/lid-mapping-<pn>.json` (value = lid) and
 * `auth/lid-mapping-<lid>_reverse.json` (value = pn).
 */
export class LidIndex {
  private readonly lidToPn = new Map<string, string>()
  private readonly pnToLid = new Map<string, string>()
  private loadedAt = 0

  constructor(private readonly authDirectory: string) {
    this.reload()
  }

  reloadIfStale(maxAgeMs = 5_000): void {
    if (Date.now() - this.loadedAt < maxAgeMs) return
    this.reload()
  }

  reload(): void {
    this.lidToPn.clear()
    this.pnToLid.clear()
    this.loadedAt = Date.now()
    let names: string[]
    try {
      names = fs.readdirSync(this.authDirectory)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.startsWith(PREFIX) || !name.endsWith('.json')) continue
      const core = name.slice(PREFIX.length, -'.json'.length)
      const value = readJsonString(path.join(this.authDirectory, name))
      if (!core || !value) continue
      if (core.endsWith(REVERSE)) {
        const lid = core.slice(0, -REVERSE.length)
        if (lid) this.lidToPn.set(lid, value)
      } else {
        this.pnToLid.set(core, value)
      }
    }
    for (const [lid, pn] of this.lidToPn) {
      if (!this.pnToLid.has(pn)) this.pnToLid.set(pn, lid)
    }
    for (const [pn, lid] of this.pnToLid) {
      if (!this.lidToPn.has(lid)) this.lidToPn.set(lid, pn)
    }
  }

  phoneUser(jid: string): string | null {
    if (!jid.trim() || isGroupJid(jid)) return null
    const user = bareUser(jid)
    if (!user) return null
    const domain = domainOf(jid)
    if (domain === 'lid') return this.lidToPn.get(user) ?? null
    if (this.lidToPn.has(user) && !this.pnToLid.has(user)) return this.lidToPn.get(user) ?? null
    return user
  }

  lidUser(jid: string): string | null {
    if (!jid.trim() || isGroupJid(jid)) return null
    const user = bareUser(jid)
    if (!user) return null
    const domain = domainOf(jid)
    if (domain === 'lid') return user
    if (this.pnToLid.has(user)) return this.pnToLid.get(user) ?? null
    if (this.lidToPn.has(user)) return user
    return null
  }

  /** Stable key so a LID row and its phone row collapse into one chat. */
  identityKey(jid: string, isGroup = false): string {
    if (isGroup || isGroupJid(jid)) return `g:${jid.trim()}`
    const phone = this.phoneUser(jid)
    if (phone) return `p:${phone}`
    const lid = this.lidUser(jid)
    if (lid) return `l:${lid}`
    return `j:${jid.trim()}`
  }

  aliases(jid: string): string[] {
    const out = new Set<string>()
    const trimmed = jid.trim()
    if (trimmed) out.add(trimmed)
    if (!trimmed || isGroupJid(trimmed)) return [...out]
    const user = bareUser(trimmed)
    const phone = this.phoneUser(trimmed)
    const lid = this.lidUser(trimmed)
    if (user && domainOf(trimmed) !== 'lid') out.add(`${user}@s.whatsapp.net`)
    if (phone) out.add(`${phone}@s.whatsapp.net`)
    if (lid) out.add(`${lid}@lid`)
    return [...out]
  }

  sameChat(left: string, right: string): boolean {
    if (!left.trim() || !right.trim()) return false
    if (left.trim() === right.trim()) return true
    if (isGroupJid(left) || isGroupJid(right)) return chatMatches(left, right) && isGroupJid(left) && isGroupJid(right)
    return this.identityKey(left) === this.identityKey(right)
  }
}

export function readSelfProfile(authDirectory: string): SelfProfile {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(authDirectory, 'creds.json'), 'utf8')) as {
      me?: { id?: unknown; lid?: unknown; name?: unknown }
    }
    const me = creds.me ?? {}
    return {
      name: typeof me.name === 'string' && me.name.trim() ? me.name.trim() : null,
      phone: typeof me.id === 'string' ? bareUser(me.id) || null : null,
      lid: typeof me.lid === 'string' ? bareUser(me.lid) || null : null,
    }
  } catch {
    return { name: null, phone: null, lid: null }
  }
}
