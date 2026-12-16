import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { dropReason, describeMessage, extractBaileysMessage } from '../src/baileys-transport.ts'
import { DaemonClient } from '../src/client.ts'
import { saveConfig } from '../src/config.ts'
import { Daemon } from '../src/daemon.ts'
import { installConsoleCapture } from '../src/diagnostics.ts'
import { createLogger, logsDir, readLastRecord, redact, resolveLevel } from '../src/log.ts'
import { formatEntry, parseLine, parseSince, readEntries } from '../src/logs-view.ts'
import { MockTransport } from '../src/mock-transport.ts'

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-log-'))
}

function readJsonl(home: string): Record<string, unknown>[] {
  const dir = logsDir(home)
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    )
}

test('logger writes one JSON line per event with ISO and ART time, and never key material', () => {
  const home = tempHome()
  const logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug' })
  logger.info('hello', {
    privKey: Buffer.from('secret-bytes'),
    session: { privKey: Buffer.alloc(32), registrationId: 7, nested: { mediaKey: 'abc' } },
    bytes: new Uint8Array(5),
    long: 'x'.repeat(500),
    ts: 'collides-with-core-key',
  })
  logger.child('transport').warn('second')
  const lines = readJsonl(home)
  assert.equal(lines.length, 2)
  const first = lines[0] as Record<string, unknown>
  assert.equal(first.event, 'hello')
  assert.equal(first.component, 'daemon')
  assert.equal(first.pid, process.pid)
  assert.match(String(first.ts), /^\d{4}-\d\d-\d\dT.*Z$/)
  assert.match(String(first.art), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/)
  assert.equal(first.privKey, '[redacted]')
  assert.equal((first.session as Record<string, unknown>).privKey, '[redacted]')
  assert.equal(((first.session as { nested: Record<string, unknown> }).nested).mediaKey, '[redacted]')
  assert.equal(first.bytes, '[bytes 5]')
  assert.ok(String(first.long).length < 400)
  assert.equal(first.field_ts, 'collides-with-core-key')
  assert.equal((lines[1] as Record<string, unknown>).component, 'transport')
  assert.match(path.basename(logger.filePath() ?? ''), /^daemon-\d{4}-\d\d-\d\d\.jsonl$/)
})

test('level comes from WHATSAPP_CHANNEL_DEBUG and low levels are skipped', () => {
  assert.equal(resolveLevel(undefined), 'debug')
  assert.equal(resolveLevel('1'), 'debug')
  assert.equal(resolveLevel('info'), 'info')
  assert.equal(resolveLevel('0'), 'warn')
  const home = tempHome()
  const logger = createLogger({ home, component: 'mcp', file: 'mcp-x', level: 'warn' })
  logger.debug('d')
  logger.info('i')
  logger.warn('w')
  logger.error('e')
  assert.deepEqual(readJsonl(home).map((line) => line.event), ['w', 'e'])
})

test('size cap drops low levels but keeps warnings; readLastRecord finds the tail', () => {
  const home = tempHome()
  const logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug', maxBytes: 600 })
  for (let i = 0; i < 20; i += 1) logger.info('filler', { i, pad: 'y'.repeat(60) })
  logger.error('still_written')
  const events = readJsonl(home).map((line) => line.event)
  assert.ok(events.includes('log_cap_reached'))
  assert.ok(events.includes('still_written'))
  assert.ok(events.filter((event) => event === 'filler').length < 20)
  assert.equal(readLastRecord(home, 'daemon')?.event, 'still_written')
  assert.equal(readLastRecord(home, 'nothing'), null)
})

test('redact bounds depth, arrays and errors', () => {
  const deep = { a: { b: { c: { d: { e: 1 } } } } }
  assert.equal(JSON.stringify(redact(deep)).includes('[deep]'), true)
  assert.equal((redact(new Array(50).fill(1)) as unknown[]).length, 21)
  const error = redact(new Error('boom')) as { name: string; message: string; stack: string }
  assert.equal(error.message, 'boom')
  assert.match(error.stack, /Error: boom/)
})

test('libsignal "Closing session" prints become one key-free event', () => {
  const home = tempHome()
  const logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug' })
  const printed: unknown[][] = []
  const original = console.info
  console.info = (...args: unknown[]) => void printed.push(args)
  try {
    installConsoleCapture(logger)
    console.info('Closing session:', { indexInfo: { created: 1, used: 2, closed: -1 }, currentRatchet: { ephemeralKeyPair: { privKey: Buffer.alloc(32, 7) } } })
    console.info('plain text from somewhere')
  } finally {
    console.info = original
  }
  const lines = readJsonl(home)
  const session = lines.find((line) => line.event === 'libsignal_session')
  assert.ok(session)
  assert.deepEqual(session?.session, { created: 1, used: 2, closed: -1 })
  assert.equal(JSON.stringify(lines).includes('privKey'), false)
  assert.equal(printed.length, 1, 'the session dump is not printed, other output still is')
})

test('an audio-only message becomes an [audio] placeholder with attachment info', () => {
  const voice = extractBaileysMessage({
    key: { remoteJid: '111@s.whatsapp.net', id: 'AUD1', fromMe: false },
    messageTimestamp: 1_700_000_000,
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 7 } },
  } as never)
  assert.equal(voice?.body, '[audio]')
  assert.equal(voice?.hasMedia, true)
  assert.equal(voice?.mediaKind, 'audio')
  assert.equal(voice?.mediaMime, 'audio/ogg; codecs=opus')

  const wrapped = extractBaileysMessage({
    key: { remoteJid: '111@lid', id: 'AUD2', fromMe: false },
    messageTimestamp: 1_700_000_000,
    message: { ephemeralMessage: { message: { audioMessage: { mimetype: 'audio/ogg', ptt: true } } } },
  } as never)
  assert.equal(wrapped?.body, '[audio]')
})

test('drop reasons explain decryption failures and unsupported content', () => {
  const cipher = { key: { remoteJid: '1@s.whatsapp.net', id: 'C1' }, messageStubType: 2, messageStubParameters: ['Message absent from node'] }
  assert.match(dropReason(cipher as never), /^decrypt_failed \(Message absent from node\)/)
  assert.equal(describeMessage(cipher as never).stub, 'CIPHERTEXT')
  const poll = { key: { remoteJid: '1@s.whatsapp.net', id: 'P1' }, message: { locationMessage: { degreesLatitude: 1 } } }
  assert.match(dropReason(poll as never), /^unsupported_content \(locationMessage\)/)
  const proto = { key: { remoteJid: '1@s.whatsapp.net', id: 'X1' }, message: { protocolMessage: { type: 0 } } }
  assert.match(dropReason(proto as never), /^protocol_only/)
  assert.equal(dropReason({ key: { remoteJid: 'status@broadcast', id: 'S' } } as never), 'ignored_chat')
})

test('the daemon logs routing, push, ack and warns when a history message is not pushed', async () => {
  const home = tempHome()
  const project = path.join(home, 'proj')
  fs.mkdirSync(project)
  saveConfig(project, { links: [{ chat: '111@s.whatsapp.net', label: 'Ana', mode: 'all', allow: [] }], reply: 'ask', sendDelayMs: { min: 0, max: 0 } })
  const logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug' })
  const daemon = new Daemon({ home, transport: new MockTransport(path.join(home, 'media')), delay: async () => {}, log: () => {}, logger })
  await daemon.start()
  const client = await DaemonClient.connect(home)
  try {
    await client.request('subscribe', { cwd: project, sessionId: 's' })
    await client.request('ingest', { message: { id: 'm1', chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net', text: 'hola' } })
    await client.request('ingest', { kind: 'history', message: { id: 'm2', chatJid: '111@s.whatsapp.net', senderJid: '111@s.whatsapp.net', text: 'viejo' } })
    await client.request('ingest', { message: { id: 'zz', chatJid: '555@s.whatsapp.net', senderJid: '555@s.whatsapp.net', text: 'otro chat' } })
    await client.request('ack', { ids: [{ id: 'm1', chatJid: '111@s.whatsapp.net' }] })
  } finally {
    client.close()
    await daemon.close('test')
  }
  const events = readJsonl(home)
  const names = events.map((line) => line.event)
  for (const expected of ['subscribed', 'inbound', 'route', 'pending_insert', 'push', 'history_not_pushed', 'inbound_unlinked', 'ack', 'daemon_close']) {
    assert.ok(names.includes(expected), `missing event ${expected}: ${names.join(',')}`)
  }
  const route = events.find((line) => line.event === 'route')
  assert.equal(route?.deliver, true)
  assert.equal(route?.reason, 'linked')
  const history = events.find((line) => line.event === 'history_not_pushed')
  assert.equal(history?.id, 'm2')
  assert.deepEqual((history?.wouldDeliver as { deliver: boolean }[])[0]?.deliver, true)
})

test('logs viewer filters by time, component and level and prints readable lines', () => {
  const home = tempHome()
  const logger = createLogger({ home, component: 'daemon', file: 'daemon', level: 'debug' })
  logger.info('one', { chat: 'x@s.whatsapp.net', note: 'has space' })
  logger.child('transport').warn('two')
  assert.equal(readEntries(home, { components: ['transport'] }).length, 1)
  assert.equal(readEntries(home, { minLevel: 'warn' }).length, 1)
  assert.equal(readEntries(home, { grep: 'x@s.whatsapp.net' }).length, 1)
  assert.equal(readEntries(home, { sinceMs: Date.now() + 60_000 }).length, 0)
  assert.ok(parseSince('2h') < Date.now() - 7_000_000)
  assert.throws(() => parseSince('banana'))
  const entry = readEntries(home, {})[0]
  assert.ok(entry)
  const text = formatEntry(entry)
  assert.match(text, /INFO\s+daemon\[\d+\] one chat=x@s\.whatsapp\.net note="has space"/)
  assert.equal(parseLine('not json'), null)
})

test('offline-queued (append) incoming messages are recent enough to push, own and old ones are not', async () => {
  const { isRecentIncoming } = await import('../src/baileys-transport.ts')
  const now = Math.floor(Date.now() / 1000)
  const hour = 3_600_000
  const text = { conversation: 'hola' }
  assert.equal(isRecentIncoming({ key: { fromMe: false }, messageTimestamp: now - 60, message: text } as never, 12 * hour), true)
  assert.equal(isRecentIncoming({ key: { fromMe: true }, messageTimestamp: now - 60, message: text } as never, 12 * hour), false)
  assert.equal(isRecentIncoming({ key: { fromMe: false }, messageTimestamp: now - 13 * 3600, message: text } as never, 12 * hour), false)
  const { offlineDecision } = await import('../src/baileys-transport.ts')
  assert.equal(offlineDecision({ key: { fromMe: false }, messageTimestamp: now - 60, messageStubType: 40 } as never, 12 * hour).reason, 'stub_or_no_content')
  assert.equal(offlineDecision({ key: { fromMe: false }, messageTimestamp: now - 60, message: text } as never, 12 * hour).reason, 'recent_incoming')
})
