import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChatRecord, InboundMessage, StoredMessage } from './types.js'

const BODY_LIMIT = 16_000

type MessageRow = {
  id: string
  chat_jid: string
  sender_jid: string
  sender_pn: string | null
  sender_name: string | null
  body: string
  timestamp: number
  from_me: number
  is_group: number
  mentioned_json: string
  has_media: number
  media_kind: string | null
  media_path: string | null
  media_mime: string | null
  quote_id: string | null
  raw_key_json: string | null
  raw_message_json: string | null
  ingest: string
}

export class MessageStore {
  private readonly db: DatabaseSync

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        sender_pn TEXT,
        sender_name TEXT,
        body TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        from_me INTEGER NOT NULL,
        is_group INTEGER NOT NULL,
        mentioned_json TEXT NOT NULL,
        has_media INTEGER NOT NULL,
        media_kind TEXT,
        media_path TEXT,
        media_mime TEXT,
        quote_id TEXT,
        raw_key_json TEXT,
        raw_message_json TEXT,
        ingest TEXT NOT NULL,
        PRIMARY KEY (id, chat_jid)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        message_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        PRIMARY KEY (message_id, chat_jid, project_id)
      );
      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT,
        is_group INTEGER NOT NULL,
        last_message_at INTEGER,
        preview TEXT
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL UNIQUE,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  close(): void {
    this.db.close()
  }

  registerProject(id: string, cwd: string, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, cwd, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at`,
      )
      .run(id, cwd, now)
  }

  listProjects(): { id: string; cwd: string }[] {
    const rows = this.db.prepare('SELECT id, cwd FROM projects ORDER BY updated_at').all() as { id: string; cwd: string }[]
    return rows.map((row) => ({ id: row.id, cwd: row.cwd }))
  }

  upsertChat(chat: ChatRecord): void {
    this.db
      .prepare(
        `INSERT INTO chats (jid, name, is_group, last_message_at, preview) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET
           name = COALESCE(excluded.name, chats.name),
           is_group = excluded.is_group,
           last_message_at = CASE
             WHEN excluded.last_message_at IS NULL THEN chats.last_message_at
             WHEN chats.last_message_at IS NULL THEN excluded.last_message_at
             ELSE MAX(chats.last_message_at, excluded.last_message_at)
           END,
           preview = COALESCE(excluded.preview, chats.preview)`,
      )
      .run(
        chat.jid,
        chat.name,
        chat.isGroup ? 1 : 0,
        chat.lastMessageAt,
        chat.preview ? chat.preview.slice(0, 80) : null,
      )
  }

  listChats(limit: number): ChatRecord[] {
    const rows = this.db
      .prepare(
        'SELECT jid, name, is_group, last_message_at, preview FROM chats ORDER BY last_message_at IS NULL, last_message_at DESC, name LIMIT ?',
      )
      .all(limit) as {
      jid: string
      name: string | null
      is_group: number
      last_message_at: number | null
      preview: string | null
    }[]
    return rows.map((row) => ({
      jid: row.jid,
      name: row.name,
      isGroup: row.is_group === 1,
      lastMessageAt: row.last_message_at,
      preview: row.preview,
    }))
  }

  upsertMessage(message: InboundMessage, ingest: StoredMessage['ingest'], mediaPath: string | null = null): void {
    const rawMessage = message.rawMessage === null || message.rawMessage === undefined ? null : JSON.stringify(message.rawMessage)
    this.db
      .prepare(
        `INSERT INTO messages (
           id, chat_jid, sender_jid, sender_pn, sender_name, body, timestamp, from_me, is_group,
           mentioned_json, has_media, media_kind, media_path, media_mime, quote_id, raw_key_json,
           raw_message_json, ingest
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id, chat_jid) DO UPDATE SET
           sender_name = COALESCE(excluded.sender_name, messages.sender_name),
           body = excluded.body,
           raw_key_json = COALESCE(excluded.raw_key_json, messages.raw_key_json),
           raw_message_json = COALESCE(excluded.raw_message_json, messages.raw_message_json),
           media_path = COALESCE(messages.media_path, excluded.media_path)`,
      )
      .run(
        message.id,
        message.chatJid,
        message.senderJid,
        message.senderPn,
        message.senderName,
        message.body.slice(0, BODY_LIMIT),
        message.timestamp,
        message.fromMe ? 1 : 0,
        message.isGroup ? 1 : 0,
        JSON.stringify(message.mentionedJids),
        message.hasMedia ? 1 : 0,
        message.mediaKind,
        mediaPath,
        message.mediaMime,
        message.quoteId,
        message.rawKey ? JSON.stringify(message.rawKey) : null,
        rawMessage && rawMessage.length <= 250_000 ? rawMessage : null,
        ingest,
      )
  }

  getMessage(chatJid: string, id: string): StoredMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, id) as MessageRow | undefined
    return row ? rowToMessage(row) : null
  }

  getRawMessage(chatJid: string, id: string): unknown | null {
    const row = this.db
      .prepare('SELECT raw_message_json FROM messages WHERE chat_jid = ? AND id = ?')
      .get(chatJid, id) as { raw_message_json: string | null } | undefined
    if (!row?.raw_message_json) return null
    try {
      return JSON.parse(row.raw_message_json)
    } catch {
      return null
    }
  }

  setMedia(chatJid: string, id: string, mediaPath: string, mediaMime: string | null): void {
    this.db
      .prepare('UPDATE messages SET media_path = ?, media_mime = COALESCE(?, media_mime) WHERE chat_jid = ? AND id = ?')
      .run(mediaPath, mediaMime, chatJid, id)
  }

  /**
   * Insert a pending delivery. Returns false when a row already exists
   * (pending or already delivered) so a duplicate event is not pushed again.
   */
  insertPending(projectId: string, messageId: string, chatJid: string, now = Date.now()): boolean {
    const existing = this.deliveryStatus(projectId, messageId, chatJid)
    if (existing) return false
    this.db
      .prepare(
        'INSERT INTO deliveries (message_id, chat_jid, project_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(messageId, chatJid, projectId, 'pending', now)
    return true
  }

  deliveryStatus(projectId: string, messageId: string, chatJid: string): 'pending' | 'delivered' | null {
    const row = this.db
      .prepare('SELECT status FROM deliveries WHERE project_id = ? AND message_id = ? AND chat_jid = ?')
      .get(projectId, messageId, chatJid) as { status: string } | undefined
    if (row?.status === 'pending' || row?.status === 'delivered') return row.status
    return null
  }

  pendingForProject(projectId: string, limit: number): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
         JOIN deliveries d ON d.message_id = m.id AND d.chat_jid = m.chat_jid
         WHERE d.project_id = ? AND d.status = 'pending'
         ORDER BY m.timestamp ASC
         LIMIT ?`,
      )
      .all(projectId, limit) as MessageRow[]
    return rows.map(rowToMessage)
  }

  countPending(projectId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE project_id = ? AND status = 'pending'")
      .get(projectId) as { n: number }
    return Number(row.n)
  }

  markDelivered(projectId: string, items: { id: string; chatJid: string }[], now = Date.now()): number {
    const stmt = this.db.prepare(
      `UPDATE deliveries SET status = 'delivered', delivered_at = ?
       WHERE project_id = ? AND message_id = ? AND chat_jid = ? AND status = 'pending'`,
    )
    let changed = 0
    for (const item of items) {
      const result = stmt.run(now, projectId, item.id, item.chatJid)
      changed += Number(result.changes ?? 0)
    }
    return changed
  }

  fetchMessages(chatJid: string, limit: number, before?: number): StoredMessage[] {
    const rows = (
      before === undefined
        ? this.db
            .prepare('SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?')
            .all(chatJid, limit)
        : this.db
            .prepare('SELECT * FROM messages WHERE chat_jid = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT ?')
            .all(chatJid, before, limit)
    ) as MessageRow[]
    return rows.map(rowToMessage).reverse()
  }

  messagesSince(chatJid: string, since: number): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE chat_jid = ? AND timestamp >= ? ORDER BY timestamp ASC')
      .all(chatJid, since) as MessageRow[]
    return rows.map(rowToMessage)
  }
}

function rowToMessage(row: MessageRow): StoredMessage {
  let mentioned: string[] = []
  try {
    const parsed = JSON.parse(row.mentioned_json) as unknown
    if (Array.isArray(parsed)) mentioned = parsed.filter((item) => typeof item === 'string')
  } catch {
    mentioned = []
  }
  const ingest = row.ingest === 'history' || row.ingest === 'mock' ? row.ingest : 'live'
  return {
    id: row.id,
    chatJid: row.chat_jid,
    senderJid: row.sender_jid,
    senderPn: row.sender_pn,
    senderName: row.sender_name,
    body: row.body,
    timestamp: row.timestamp,
    fromMe: row.from_me === 1,
    isGroup: row.is_group === 1,
    mentionedJids: mentioned,
    hasMedia: row.has_media === 1,
    mediaKind: row.media_kind,
    mediaPath: row.media_path,
    mediaMime: row.media_mime,
    quoteId: row.quote_id,
    rawKeyJson: row.raw_key_json,
    ingest,
  }
}