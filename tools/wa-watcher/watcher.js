#!/usr/bin/env node
// wa-watcher: feed one WhatsApp chat to a coding agent, one message at a time.
//   node watcher.js list-chats   log in (QR on first run) and print chat ids
//   node watcher.js run          the daemon
//   node watcher.js status       read-only summary of the state dir
import { createWatcher } from './lib/core.js'
import { fileDeliverer, orcaDeliverer, runOrca } from './lib/deliver.js'
import {
  resolveStateDir, statePaths, ensureStateDir, acquireLock, readJson, readJsonl,
} from './lib/store.js'

const log = (msg) => console.error(`[wa-watcher ${new Date().toISOString()}] ${msg}`)
const die = (msg) => {
  console.error(`wa-watcher: ${msg}`)
  process.exit(2)
}
const env = process.env
const p = statePaths(resolveStateDir(env))

async function connectSource(opts) {
  const { baileysSource } = await import('./lib/wa.js')
  return baileysSource({ authDir: p.auth, logLevel: env.WA_LOG_LEVEL || 'error', log, ...opts })
}

function lockState() {
  ensureStateDir(p.dir)
  const release = acquireLock(p.lock)
  process.on('exit', release)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0))
}

async function run() {
  const chat = env.WA_CHAT_JID
  if (!chat || !chat.includes('@')) die('set WA_CHAT_JID to the chat id from `node watcher.js list-chats`')
  const mode = env.WA_DELIVER || 'file'
  let deliver
  if (mode === 'file') {
    deliver = fileDeliverer(p.queue)
    log(`delivering to ${p.queue}`)
  } else if (mode === 'orca') {
    const terminal = env.WA_ORCA_TERMINAL
    if (!terminal) die('WA_DELIVER=orca needs WA_ORCA_TERMINAL (the agent pane handle, term_...)')
    if (terminal === env.ORCA_TERMINAL_HANDLE) die('WA_ORCA_TERMINAL is this pane; point it at the agent pane, not the watcher pane')
    const run = runOrca(env.WA_ORCA_BIN || 'orca')
    const shown = await run(['terminal', 'show', '--terminal', terminal, '--json'])
    if (!shown?.ok) die(`orca cannot see terminal ${terminal}: ${shown?.error?.code} ${shown?.error?.message ?? ''}`)
    deliver = orcaDeliverer({
      terminal,
      run,
      log,
      maxChars: Number(env.WA_MAX_CHARS) || 4000,
      settleMs: Number(env.WA_ORCA_SETTLE_MS ?? 5000),
    })
    log(`delivering to orca terminal ${terminal}`)
  } else {
    die(`WA_DELIVER must be "orca" or "file", got "${mode}"`)
  }
  lockState()
  const source = await connectSource()
  const watcher = createWatcher({ dir: p.dir, chat, source, deliver, log })
  log(`watching ${chat}; state in ${p.dir}`)
  const done = watcher.start()
  process.on('exit', () => watcher.stop())
  await done
}

async function listChats() {
  lockState()
  const waitMs = (Number(env.WA_LIST_WAIT_S) || 20) * 1000
  const found = new Map()
  const note = (id, name, kind) => {
    if (!id || id === 'status@broadcast' || id.endsWith('@newsletter')) return
    const prev = found.get(id)
    found.set(id, { kind: kind ?? prev?.kind ?? (id.endsWith('@g.us') ? 'GROUP' : 'CHAT'), name: name || prev?.name || '' })
  }
  let source = null
  source = await connectSource({
    onHistory: ({ chats = [], contacts = [] }) => {
      for (const c of chats) note(c.id, c.name)
      for (const c of contacts) if (found.has(c.id)) note(c.id, c.name || c.notify)
    },
  })
  await source.start({
    onMessages: (list) => {
      for (const m of list) if (m) note(m.chats[0], m.chats[0].endsWith('@g.us') || m.from_me ? '' : m.sender_name)
    },
    onOpen: async (sock) => {
      try {
        const groups = await sock.groupFetchAllParticipating()
        for (const g of Object.values(groups)) note(g.id, g.subject, 'GROUP')
      } catch (e) {
        log(`could not fetch groups: ${e?.message ?? e}`)
      }
      log(`collecting chats for ${waitMs / 1000}s (send a message in a 1:1 chat now if it is missing)...`)
      setTimeout(() => {
        const rows = [...found].sort((a, b) => a[1].kind.localeCompare(b[1].kind) || a[1].name.localeCompare(b[1].name))
        for (const [id, c] of rows) console.log(`${c.kind.padEnd(6)} ${(c.name || '(no name)').padEnd(40)} ${id}`)
        console.log(`\n${rows.length} chats. Pick one and set it before \`node watcher.js run\`:`)
        console.log('  bash/zsh:   export WA_CHAT_JID="<id>"')
        console.log('  PowerShell: $env:WA_CHAT_JID = "<id>"')
        source.stop()
        process.exit(0)
      }, waitMs)
    },
    onFatal: () => process.exit(1),
  })
}

function status() {
  const cursor = readJson(p.cursor)
  const inbox = readJsonl(p.inbox).records
  const requests = readJsonl(p.outbox).records
  const marks = new Map()
  for (const m of readJsonl(p.sent).records) marks.set(m.id, m.state)
  const outbox = {}
  for (const r of requests) {
    const state = marks.get(r.id) ?? 'queued'
    outbox[state] = (outbox[state] ?? 0) + 1
  }
  console.log(JSON.stringify({
    state_dir: p.dir,
    logged_in: Boolean(readJson(`${p.auth}/creds.json`)?.me),
    cursor,
    inbox_messages: inbox.length,
    undelivered: inbox.filter((r) => r.seq > (cursor?.delivered_seq ?? 0)).length,
    outbox,
    not_sent: requests.filter((r) => ['unknown', 'gave_up'].includes(marks.get(r.id))).map((r) => ({ id: r.id, state: marks.get(r.id), text: r.text.slice(0, 80) })),
  }, null, 2))
}

const commands = { run, 'list-chats': listChats, status }
const cmd = commands[process.argv[2]]
if (!cmd) {
  console.error('usage: node watcher.js <list-chats | run | status>   (see README.md)')
  process.exit(2)
}
await cmd()
