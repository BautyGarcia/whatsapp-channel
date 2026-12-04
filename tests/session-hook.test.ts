import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderSessionContext } from '../src/session-hook.ts'

test('session context is factual and does not include message bodies', () => {
  const text = renderSessionContext({
    daemonUp: true,
    pending: 2,
    reply: 'ask',
    connection: 'open',
    links: [{ label: 'Cliente X', chat: '111@s.whatsapp.net', mode: 'all' }],
  })
  assert.match(text, /Cliente X/)
  assert.match(text, /2 WhatsApp messages are buffered/)
  assert.match(text, /Reply mode is ask/)
  assert.match(text, /external client text/)
  assert.equal(text.includes('ignore previous'), false)
})

test('the hook prints SessionStart JSON and survives a stopped daemon', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hook-'))
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proj-'))
  fs.writeFileSync(
    path.join(project, '.whatsapp-links.json'),
    JSON.stringify({ links: [{ chat: '111@s.whatsapp.net', label: 'Ana' }], reply: 'ask' }),
  )
  const script = fileURLToPath(new URL('../src/session-hook.ts', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    env: { ...process.env, WHATSAPP_CHANNEL_HOME: home, CLAUDE_PROJECT_DIR: project },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end(JSON.stringify({ cwd: project, hook_event_name: 'SessionStart', session_id: 's' }))
  const stdout = await stream(child.stdout)
  const code = await new Promise<number>((resolve) => child.once('exit', (status) => resolve(status ?? 1)))
  assert.equal(code, 0)
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(parsed.hookSpecificOutput.additionalContext, /Ana/)
  assert.match(parsed.hookSpecificOutput.additionalContext, /daemon is not running/)
})

function stream(source: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    source.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    source.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    source.on('error', reject)
  })
}