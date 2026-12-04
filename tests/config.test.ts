import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ConfigError, effectiveReply, emptyConfig, loadConfig, parseConfig, removeLink, saveConfig, upsertLink } from '../src/config.ts'

test('parseConfig fills defaults', () => {
  const config = parseConfig({})
  assert.deepEqual(config, emptyConfig())
})

test('parseConfig accepts a full project file', () => {
  const config = parseConfig({
    links: [{ chat: '54911@s.whatsapp.net', label: 'Cliente X', mode: 'mentions', allow: ['54911'] }],
    reply: 'auto',
    sendDelayMs: { min: 100, max: 200 },
    ignored: true,
  })
  assert.equal(config.links[0]?.label, 'Cliente X')
  assert.equal(config.links[0]?.mode, 'mentions')
  assert.equal(config.reply, 'auto')
  assert.deepEqual(config.sendDelayMs, { min: 100, max: 200 })
})

test('parseConfig rejects a bad mode, reply, and delay', () => {
  assert.throws(() => parseConfig({ links: [{ chat: '1', mode: 'everything' }] }), ConfigError)
  assert.throws(() => parseConfig({ reply: 'yolo' }), ConfigError)
  assert.throws(() => parseConfig({ sendDelayMs: { min: 50, max: 10 } }), ConfigError)
  assert.throws(() => parseConfig({ sendDelayMs: { min: 0, max: 99_999 } }), ConfigError)
  assert.throws(() => parseConfig({ links: [{ label: 'missing chat' }] }), ConfigError)
  assert.throws(() => parseConfig([]), ConfigError)
})

test('label defaults to the chat jid and allow defaults to empty', () => {
  const config = parseConfig({ links: [{ chat: 'abc@g.us' }] })
  assert.equal(config.links[0]?.label, 'abc@g.us')
  assert.deepEqual(config.links[0]?.allow, [])
  assert.equal(config.links[0]?.mode, 'all')
})

test('save and load round-trip, and missing file is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cfg-'))
  assert.equal(loadConfig(dir).links.length, 0)
  const config = upsertLink(emptyConfig(), { chat: '1@s.whatsapp.net', label: 'Ana', mode: 'all', allow: [] })
  const file = saveConfig(dir, config)
  assert.equal(path.basename(file), '.whatsapp-links.json')
  assert.deepEqual(loadConfig(dir).links[0]?.label, 'Ana')
  saveConfig(dir, removeLink(loadConfig(dir), '1@s.whatsapp.net'))
  assert.equal(loadConfig(dir).links.length, 0)
  fs.writeFileSync(file, '{')
  assert.throws(() => loadConfig(dir), ConfigError)
})
test('per-chat reply and policy are kept', () => {
  const config = parseConfig({
    reply: 'ask',
    links: [{ chat: '1@lid', label: 'Andy', reply: 'auto', policy: 'No escribas de noche.' }],
  })
  assert.equal(config.links[0]?.reply, 'auto')
  assert.equal(config.links[0]?.policy, 'No escribas de noche.')
  assert.equal(effectiveReply(config.reply, config.links[0]!), 'auto')
})
