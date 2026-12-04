import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyConfig, type ProjectConfig } from '../src/config.ts'
import { chatMatches, senderAllowed } from '../src/jid.ts'
import { routeMessage } from '../src/routing.ts'
import type { InboundMessage } from '../src/types.ts'

const self = ['5491100000000@s.whatsapp.net', '111@lid']

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: 'm1',
    chatJid: '5491111111111@s.whatsapp.net',
    senderJid: '5491111111111@s.whatsapp.net',
    senderPn: null,
    senderName: 'Ana',
    body: 'hola',
    timestamp: 1,
    fromMe: false,
    isGroup: false,
    mentionedJids: [],
    hasMedia: false,
    mediaKind: null,
    mediaMime: null,
    quoteId: null,
    rawKey: null,
    rawMessage: null,
    ...overrides,
  }
}

function config(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return { ...emptyConfig(), ...overrides }
}

test('chat and sender matching accepts phones, JIDs, and LIDs', () => {
  assert.equal(chatMatches('5491111111111', '5491111111111@s.whatsapp.net'), true)
  assert.equal(chatMatches('5491111111111@s.whatsapp.net', '5491111111111@lid'), true)
  assert.equal(chatMatches('120363@g.us', '120363@g.us'), true)
  assert.equal(chatMatches('5491111111111@s.whatsapp.net', '5491999999999@s.whatsapp.net'), false)
  assert.equal(senderAllowed(['+54 911 1111 1111'], '999@lid', '5491111111111@s.whatsapp.net'), true)
  assert.equal(senderAllowed(['5491111111111'], '999@lid', null), false)
  assert.equal(senderAllowed([], 'anyone@s.whatsapp.net', null), true)
})

test('an unlinked chat and our own messages are not delivered', () => {
  const linked = config({ links: [{ chat: '5491111111111@s.whatsapp.net', label: 'Ana', mode: 'all', allow: [] }] })
  assert.equal(routeMessage(message({ chatJid: 'other@s.whatsapp.net' }), linked, self).reason, 'chat_not_linked')
  assert.equal(routeMessage(message({ fromMe: true }), linked, self).reason, 'from_me')
  assert.equal(routeMessage(message(), linked, self).deliver, true)
})

test('allow list is per sender, and an empty allow list accepts the linked chat', () => {
  const restricted = config({
    links: [{ chat: '5491111111111@s.whatsapp.net', label: 'Ana', mode: 'all', allow: ['5491111111111'] }],
  })
  assert.equal(routeMessage(message(), restricted, self).deliver, true)
  assert.equal(
    routeMessage(message({ senderJid: '5491999999999@s.whatsapp.net' }), restricted, self).reason,
    'sender_not_allowed',
  )
})

test('group mentions mode delivers only when the account is mentioned; DMs ignore it', () => {
  const group = config({
    links: [{ chat: '120363@g.us', label: 'Grupo', mode: 'mentions', allow: [] }],
  })
  const base = message({ chatJid: '120363@g.us', senderJid: '5491111111111@s.whatsapp.net', isGroup: true })
  assert.equal(routeMessage(base, group, self).reason, 'not_mentioned')
  assert.equal(routeMessage({ ...base, mentionedJids: ['111@lid'] }, group, self).reason, 'mentioned')
  const dm = config({
    links: [{ chat: '5491111111111@s.whatsapp.net', label: 'Ana', mode: 'mentions', allow: [] }],
  })
  assert.equal(routeMessage(message(), dm, self).deliver, true)
})

test('two projects route independently', () => {
  const a = config({ links: [{ chat: '111@s.whatsapp.net', label: 'A', mode: 'all', allow: [] }] })
  const b = config({ links: [{ chat: '222@s.whatsapp.net', label: 'B', mode: 'all', allow: [] }] })
  const inbound = message({ chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net' })
  assert.equal(routeMessage(inbound, a, self).deliver, true)
  assert.equal(routeMessage(inbound, b, self).deliver, false)
})