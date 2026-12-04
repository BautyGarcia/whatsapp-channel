import assert from 'node:assert/strict'
import test from 'node:test'
import { extractBaileysMessage } from '../src/baileys-transport.ts'

test('extracts a group mention and skips status broadcasts', () => {
  const parsed = extractBaileysMessage({
    key: {
      remoteJid: '120363@g.us',
      id: 'MID1',
      fromMe: false,
      participant: '999@lid',
      participantAlt: '5491111111111@s.whatsapp.net',
    },
    pushName: 'Ana',
    messageTimestamp: 1_700_000_000,
    message: {
      extendedTextMessage: {
        text: 'hola',
        contextInfo: { mentionedJid: ['5491100000000@s.whatsapp.net'], stanzaId: 'quoted-1' },
      },
    },
  } as never)
  assert.ok(parsed)
  assert.equal(parsed?.isGroup, true)
  assert.equal(parsed?.senderJid, '999@lid')
  assert.equal(parsed?.senderPn, '5491111111111@s.whatsapp.net')
  assert.equal(parsed?.body, 'hola')
  assert.equal(parsed?.timestamp, 1_700_000_000_000)
  assert.deepEqual(parsed?.mentionedJids, ['5491100000000@s.whatsapp.net'])
  assert.equal(parsed?.quoteId, 'quoted-1')

  const image = extractBaileysMessage({
    key: { remoteJid: '111@s.whatsapp.net', id: 'img', fromMe: false },
    messageTimestamp: 10,
    message: { imageMessage: { caption: 'mira', mimetype: 'image/jpeg' } },
  } as never)
  assert.equal(image?.hasMedia, true)
  assert.equal(image?.mediaKind, 'image')
  assert.equal(image?.body, 'mira')

  const status = extractBaileysMessage({
    key: { remoteJid: 'status@broadcast', id: 's' },
    message: { conversation: 'story' },
  } as never)
  assert.equal(status, null)
})