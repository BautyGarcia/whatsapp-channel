import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MessageStore } from '../src/store.ts'
import type { InboundMessage } from '../src/types.ts'

function inbound(id: string, chat = '111@s.whatsapp.net'): InboundMessage {
  return {
    id,
    chatJid: chat,
    senderJid: '111@s.whatsapp.net',
    senderPn: null,
    senderName: 'Ana',
    body: `body ${id}`,
    timestamp: Number(id.replace(/\D/g, '')) || 1,
    fromMe: false,
    isGroup: false,
    mentionedJids: ['222@s.whatsapp.net'],
    hasMedia: false,
    mediaKind: null,
    mediaMime: null,
    quoteId: null,
    rawKey: { id, remoteJid: chat, fromMe: false },
    rawMessage: { key: { id } },
  }
}

test('pending, delivered, and history stay distinct per project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-store-'))
  const store = new MessageStore(path.join(dir, 'messages.sqlite'))
  store.upsertMessage(inbound('m1'), 'live')
  store.upsertMessage(inbound('m2'), 'history')
  assert.equal(store.insertPending('proj-a', 'm1', '111@s.whatsapp.net'), true)
  assert.equal(store.insertPending('proj-a', 'm1', '111@s.whatsapp.net'), false)
  assert.equal(store.insertPending('proj-b', 'm1', '111@s.whatsapp.net'), true)
  assert.equal(store.pendingForProject('proj-a', 10).map((row) => row.id).join(), 'm1')
  assert.equal(store.countPending('proj-b'), 1)
  assert.equal(store.markDelivered('proj-a', [{ id: 'm1', chatJid: '111@s.whatsapp.net' }]), 1)
  assert.equal(store.pendingForProject('proj-a', 10).length, 0)
  assert.equal(store.deliveryStatus('proj-a', 'm1', '111@s.whatsapp.net'), 'delivered')
  assert.equal(store.pendingForProject('proj-b', 10).length, 1)
  const history = store.fetchMessages('111@s.whatsapp.net', 10)
  assert.deepEqual(history.map((row) => row.id), ['m1', 'm2'])
  assert.deepEqual(history[0]?.mentionedJids, ['222@s.whatsapp.net'])
  store.close()

  const reopened = new MessageStore(path.join(dir, 'messages.sqlite'))
  assert.equal(reopened.deliveryStatus('proj-a', 'm1', '111@s.whatsapp.net'), 'delivered')
  reopened.close()
})

test('chat directory keeps the latest preview', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-chats-'))
  const store = new MessageStore(path.join(dir, 'messages.sqlite'))
  store.upsertChat({ jid: '1@g.us', name: null, isGroup: true, lastMessageAt: 10, preview: 'old' })
  store.upsertChat({ jid: '1@g.us', name: 'Grupo', isGroup: true, lastMessageAt: 5, preview: null })
  store.upsertChat({ jid: '2@s.whatsapp.net', name: 'Ana', isGroup: false, lastMessageAt: 20, preview: 'hola' })
  const chats = store.listChats(10)
  assert.equal(chats[0]?.jid, '2@s.whatsapp.net')
  const group = chats.find((chat) => chat.jid === '1@g.us')
  assert.equal(group?.name, 'Grupo')
  assert.equal(group?.lastMessageAt, 10)
  assert.equal(group?.preview, 'old')
  store.close()
})