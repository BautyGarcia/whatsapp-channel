/** Digits only, for comparing phone numbers that may include +, spaces, or a JID domain. */
export function digits(value: string): string {
  return value.replace(/\D/g, '')
}

/** The local part of a JID (`user` in `user@s.whatsapp.net` or `user@lid`). */
export function userPart(jid: string): string {
  const trimmed = jid.trim()
  const at = trimmed.indexOf('@')
  return at === -1 ? trimmed : trimmed.slice(0, at)
}

export function isGroupJid(jid: string): boolean {
  return jid.trim().toLowerCase().endsWith('@g.us')
}

export function isIgnoredChat(jid: string): boolean {
  const lower = jid.trim().toLowerCase()
  return (
    lower === 'status@broadcast' ||
    lower.endsWith('@broadcast') ||
    lower.endsWith('@newsletter')
  )
}

/**
 * True when two chat identifiers refer to the same WhatsApp chat.
 * Accepts a bare phone number, a PN JID, or a LID.
 */
export function chatMatches(linkChat: string, messageChat: string): boolean {
  const a = linkChat.trim()
  const b = messageChat.trim()
  if (!a || !b) return false
  if (a === b) return true
  const aUser = userPart(a)
  const bUser = userPart(b)
  if (aUser && aUser === bUser) return true
  const aDigits = digits(aUser)
  const bDigits = digits(bUser)
  if (aDigits.length >= 6 && aDigits === bDigits) return true
  return false
}

/** True when a sender JID or phone number is in the allow list. */
export function senderAllowed(allow: string[], senderJid: string, senderPn: string | null): boolean {
  if (allow.length === 0) return true
  const candidates = [senderJid, senderPn ?? ''].filter(Boolean)
  for (const entry of allow) {
    for (const candidate of candidates) {
      if (chatMatches(entry, candidate)) return true
    }
  }
  return false
}

/** True when any mention targets one of the account's own ids. */
export function mentionsSelf(mentionedJids: string[], selfIds: string[]): boolean {
  if (mentionedJids.length === 0 || selfIds.length === 0) return false
  for (const mention of mentionedJids) {
    for (const self of selfIds) {
      if (chatMatches(mention, self)) return true
    }
  }
  return false
}