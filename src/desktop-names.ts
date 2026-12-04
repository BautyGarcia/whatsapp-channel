import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bareUser } from './lid-map.js'
import type { LidIndex } from './lid-map.js'

export type NameBook = {
  saved: Map<string, string>
  push: Map<string, string>
  partner: Map<string, string>
}

const SHARED = path.join('Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared')

function sharedDir(root = os.homedir()): string {
  return path.join(root, SHARED)
}

function openReadonly(file: string): DatabaseSync | null {
  if (!fs.existsSync(file)) return null
  try {
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    return null
  }
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function looksLikePhone(name: string): boolean {
  const digits = name.replace(/\D/g, '')
  return digits.length >= 6 && digits === name.replace(/[\s+()-]/g, '')
}

function remember(map: Map<string, string>, jid: unknown, name: string | null): void {
  if (!name || typeof jid !== 'string') return
  const user = bareUser(jid).replace(/^\+/, '')
  if (!user || user.includes('status')) return
  if (!map.has(user)) map.set(user, name)
}

/**
 * Names already on this Mac from the WhatsApp desktop app:
 * - saved: the name in the user's address book
 * - push: the name the other person set on their own profile
 * - partner: the title WhatsApp shows for the chat, ignored when it is just a number
 */
export function loadDesktopNames(root = os.homedir()): NameBook {
  const book: NameBook = { saved: new Map(), push: new Map(), partner: new Map() }
  const dir = sharedDir(root)
  const contacts = openReadonly(path.join(dir, 'ContactsV2.sqlite'))
  if (contacts) {
    try {
      const rows = contacts
        .prepare('SELECT ZFULLNAME, ZGIVENNAME, ZPHONENUMBER, ZWHATSAPPID, ZLID FROM ZWAADDRESSBOOKCONTACT')
        .all() as { ZFULLNAME?: string; ZGIVENNAME?: string; ZPHONENUMBER?: string; ZWHATSAPPID?: string; ZLID?: string }[]
      for (const row of rows) {
        const name = clean(row.ZFULLNAME) ?? clean(row.ZGIVENNAME)
        remember(book.saved, row.ZWHATSAPPID, name)
        remember(book.saved, row.ZLID, name)
        remember(book.saved, row.ZPHONENUMBER, name)
      }
    } catch {
      // Desktop schema differs across WhatsApp versions.
    } finally {
      contacts.close()
    }
  }

  const chats = openReadonly(path.join(dir, 'ChatStorage.sqlite'))
  if (chats) {
    try {
      const pushRows = chats.prepare('SELECT ZJID, ZPUSHNAME FROM ZWAPROFILEPUSHNAME').all() as {
        ZJID?: string
        ZPUSHNAME?: string
      }[]
      for (const row of pushRows) remember(book.push, row.ZJID, clean(row.ZPUSHNAME))
      const sessions = chats.prepare('SELECT ZPARTNERNAME, ZCONTACTJID FROM ZWACHATSESSION').all() as {
        ZPARTNERNAME?: string
        ZCONTACTJID?: string
      }[]
      for (const row of sessions) {
        const name = clean(row.ZPARTNERNAME)
        if (!name || looksLikePhone(name)) continue
        remember(book.partner, row.ZCONTACTJID, name)
      }
    } catch {
      // Ignore unreadable desktop chat storage.
    } finally {
      chats.close()
    }
  }
  return book
}

function lookup(map: Map<string, string>, ids: string[]): string | null {
  for (const id of ids) {
    const name = map.get(id)
    if (name) return name
  }
  return null
}

export function desktopNameFor(jid: string, index: LidIndex, book: NameBook): string | null {
  const ids = new Set<string>()
  const user = bareUser(jid)
  if (user) ids.add(user)
  const phone = index.phoneUser(jid)
  const lid = index.lidUser(jid)
  if (phone) ids.add(phone)
  if (lid) ids.add(lid)
  const list = [...ids]
  return lookup(book.saved, list) ?? lookup(book.push, list) ?? lookup(book.partner, list)
}
