#!/usr/bin/env node
// Queue a message for the watched chat. The daemon (sole owner of the
// WhatsApp socket) sends it; this only appends one line to outbox.jsonl.
//   node send.js "text"          node send.js - < message.txt
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolveStateDir, statePaths, ensureStateDir, appendLine } from './lib/store.js'

const args = process.argv.slice(2)
const text = (args.length === 1 && args[0] === '-' ? fs.readFileSync(0, 'utf8') : args.join(' ')).replace(/\s+$/, '')
if (!text.trim()) {
  console.error('usage: node send.js "message text"   or   node send.js - < file')
  process.exit(2)
}
if (text.length > 60000) {
  console.error(`message is ${text.length} characters; WhatsApp caps text near 65536, keep it under 60000`)
  process.exit(2)
}

const p = statePaths(resolveStateDir())
ensureStateDir(p.dir)

// A writer that crashed mid-append leaves a fragment with no '\n'. Start on a
// fresh line so this request still parses (the fragment is skipped).
let lead = ''
try {
  const fd = fs.openSync(p.outbox, 'r')
  const { size } = fs.fstatSync(fd)
  if (size) {
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    if (last[0] !== 0x0a) lead = '\n'
  }
  fs.closeSync(fd)
} catch (e) {
  if (e.code !== 'ENOENT') throw e
}

const req = { id: randomUUID(), text, queued_at: new Date().toISOString() }
appendLine(p.outbox, lead + JSON.stringify(req))
const running = fs.existsSync(p.lock)
console.log(JSON.stringify({ queued: req.id, daemon_running: running }))
if (!running) console.error('note: the watcher is not running; it will send this when it starts')
