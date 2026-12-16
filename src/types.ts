/** A WhatsApp message normalized away from Baileys' proto types. */
export type InboundMessage = {
  id: string
  chatJid: string
  senderJid: string
  /** Phone-number JID when WhatsApp also sent a LID, if we have one. */
  senderPn: string | null
  senderName: string | null
  body: string
  /** Unix milliseconds. */
  timestamp: number
  fromMe: boolean
  isGroup: boolean
  mentionedJids: string[]
  hasMedia: boolean
  mediaKind: string | null
  mediaMime: string | null
  quoteId: string | null
  rawKey: Record<string, unknown> | null
  /** Full provider payload, kept so a later download can decrypt media. */
  rawMessage: unknown | null
}

export type StoredMessage = {
  id: string
  chatJid: string
  senderJid: string
  senderPn: string | null
  senderName: string | null
  body: string
  timestamp: number
  fromMe: boolean
  isGroup: boolean
  mentionedJids: string[]
  hasMedia: boolean
  mediaKind: string | null
  mediaPath: string | null
  mediaMime: string | null
  quoteId: string | null
  rawKeyJson: string | null
  ingest: 'live' | 'history' | 'mock'
  /** The link (chat) of the receiving project that matched, set on pushes and backlog. */
  linkChat?: string
}

export type ChatRecord = {
  jid: string
  name: string | null
  isGroup: boolean
  lastMessageAt: number | null
  preview: string | null
  /** Phone digits for a direct chat, including when the stored id is a LID. */
  phone?: string | null
  /** LID user for a direct chat, when known. */
  lid?: string | null
}

export type TransportState = 'connecting' | 'open' | 'close' | 'qr' | 'pairing'

export type TransportStatus = {
  state: TransportState
  detail?: string
  qr?: string
  pairingCode?: string
  selfIds: string[]
}

export type QuoteTarget = {
  id: string
  chatJid: string
  fromMe: boolean
  senderJid: string
  body: string
  rawKeyJson: string | null
}