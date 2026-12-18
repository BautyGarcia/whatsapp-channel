#!/usr/bin/env node
// Applies the patches in ../patches to installed dependencies, without patch-package.
//
// Runs as the npm "postinstall" script, so it must work for end users who install the
// published package (npm install -g / npx), where devDependencies are not installed.
// It only uses Node built-ins. Re-running it is safe: files that already contain the
// patched result are left alone. It never fails the install; problems are reported as
// warnings so a missing optional dependency cannot break "npm install".
// Pass --strict (or set APPLY_PATCHES_STRICT=1) to exit with an error instead, as the
// Docker image build does.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const patchesDir = path.join(root, 'patches')
const strict = process.argv.includes('--strict') || process.env.APPLY_PATCHES_STRICT === '1'
let problems = 0
const warn = (msg) => {
  problems++
  console.warn('[whatsapp-channel] apply-patches: ' + msg)
}

/** Split a patch-package patch file into per-file sections. */
function parsePatch(text) {
  const lines = text.split('\n')
  const files = []
  let file = null
  let hunk = null
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
      if (!m) throw new Error('unsupported diff header: ' + line)
      file = { oldPath: m[1], newPath: m[2], hunks: [], skip: false }
      files.push(file)
      hunk = null
    } else if (!file) {
      continue
    } else if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!m) throw new Error('bad hunk header: ' + line)
      hunk = { oldStart: Number(m[1]), lines: [] }
      file.hunks.push(hunk)
    } else if (!hunk) {
      if (/^(new file|deleted file|rename |copy |old mode|new mode|Binary files)/.test(line)) file.skip = true
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file": mark the previous hunk line.
      if (hunk.lines.length) hunk.lines[hunk.lines.length - 1].noEol = true
    } else if (line === '') {
      // Trailing newline of the patch file.
    } else if (line[0] === ' ' || line[0] === '+' || line[0] === '-') {
      hunk.lines.push({ kind: line[0], text: line.slice(1), noEol: false })
    }
  }
  return files
}

/** Turn file text into lines plus a flag for a trailing newline. */
function toLines(text) {
  if (text === '') return { lines: [], eol: true }
  const eol = text.endsWith('\n')
  const lines = (eol ? text.slice(0, -1) : text).split('\n')
  return { lines, eol }
}

function fromLines(lines, eol) {
  if (lines.length === 0) return ''
  return lines.join('\n') + (eol ? '\n' : '')
}

const side = (hunk, kinds) => hunk.lines.filter((l) => kinds.includes(l.kind)).map((l) => l.text)

function matchesAt(lines, at, expected) {
  if (at < 0 || at + expected.length > lines.length) return false
  for (let i = 0; i < expected.length; i++) if (lines[at + i] !== expected[i]) return false
  return true
}

/** Find expected block nearest to "hint". Returns -1 if not found. */
function findBlock(lines, expected, hint) {
  if (expected.length === 0) return Math.min(Math.max(hint, 0), lines.length)
  for (let d = 0; d <= lines.length; d++) {
    if (matchesAt(lines, hint - d, expected)) return hint - d
    if (d > 0 && matchesAt(lines, hint + d, expected)) return hint + d
  }
  return -1
}

/**
 * Locate a patched file. Patch paths start with "node_modules/". In a checkout that is
 * ./node_modules, but when the package is installed as a dependency (npm install -g,
 * npx, npm install <tarball>) npm hoists its dependencies next to it, so look in the
 * package's own node_modules first and then walk up through parent node_modules.
 */
function resolveTarget(rel) {
  const candidates = [path.join(root, rel)]
  if (rel.startsWith('node_modules/')) {
    const sub = rel.slice('node_modules/'.length)
    let dir = path.dirname(root)
    for (let i = 0; i < 10; i++) {
      if (path.basename(dir) === 'node_modules') candidates.push(path.join(dir, sub))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0]
}

function applyFile(file) {
  const target = resolveTarget(file.newPath)
  if (file.skip) {
    warn('skipping unsupported change for ' + file.newPath)
    return 'warn'
  }
  if (!fs.existsSync(target)) {
    warn(file.newPath + ' not found (dependency not installed?), skipping')
    return 'warn'
  }
  const original = fs.readFileSync(target, 'utf8')
  const { lines, eol } = toLines(original)
  const out = lines.slice()
  let offset = 0
  let applied = 0
  let already = 0
  let lastEol = eol
  for (const hunk of file.hunks) {
    const oldLines = side(hunk, [' ', '-'])
    const newLines = side(hunk, [' ', '+'])
    const base = hunk.oldStart - 1 + offset
    const at = findBlock(out, oldLines, oldLines.length === 0 ? base + 1 : base)
    // Check for the patched result first. A pure insertion leaves the original lines in
    // place, so finding the old lines does not mean the hunk still has to be applied.
    const changed = oldLines.length !== newLines.length || oldLines.some((l, i) => l !== newLines[i])
    const adds = hunk.lines.some((l) => l.kind === '+')
    const newAt = changed ? findBlock(out, newLines, newLines.length === 0 ? base + 1 : base) : -1
    // Deletion-only hunks: the remaining context also exists before patching, so only
    // treat the result as present when the original lines are gone.
    if (newAt !== -1 && (adds || at === -1)) {
      already++
      continue
    }
    if (at === -1) {
      warn('could not apply a hunk to ' + file.newPath + ' (dependency version changed?); file left unchanged')
      return 'warn'
    }
    const lastNew = hunk.lines.filter((l) => l.kind !== '-').at(-1)
    const reachesEnd = at + oldLines.length === out.length
    out.splice(at, oldLines.length, ...newLines)
    if (reachesEnd && lastNew) lastEol = !lastNew.noEol
    offset += newLines.length - oldLines.length
    applied++
  }
  if (applied === 0) return already ? 'already' : 'noop'
  fs.writeFileSync(target, fromLines(out, lastEol))
  return 'patched'
}

function main() {
  if (!fs.existsSync(patchesDir)) return
  const patches = fs.readdirSync(patchesDir).filter((f) => f.endsWith('.patch')).sort()
  for (const name of patches) {
    try {
      const files = parsePatch(fs.readFileSync(path.join(patchesDir, name), 'utf8'))
      const results = files.map((f) => applyFile(f))
      const patched = results.filter((r) => r === 'patched').length
      if (patched) console.log('[whatsapp-channel] applied ' + name + ' (' + patched + ' file(s))')
    } catch (err) {
      warn('failed to apply ' + name + ': ' + (err && err.message ? err.message : err))
    }
  }
}

main()
if (strict && problems) {
  console.error('[whatsapp-channel] apply-patches: ' + problems + ' problem(s), failing because of --strict')
  process.exit(1)
}
