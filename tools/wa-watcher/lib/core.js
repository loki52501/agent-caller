// The watcher core: intake, delivery and outbox over the state dir. It knows
// nothing about Baileys or Orca; a source and a deliver function are injected.
//
// Data shapes
//   Incoming      (source -> core)   { wa_id, chats: string[], from_me, sender, sender_name, sent_at_sec, text }
//   InboxRecord   inbox.jsonl        { seq, wa_id, chat, sender, sender_name, sent_at, seen_at, text, from_me }
//   Cursor        cursor.json        { last_wa_id, last_sent_at, last_seen_at, delivered_seq }
//   OutboxRequest outbox.jsonl       { id, text, queued_at }                      written by send.js only
//   SendMark      outbox.sent.jsonl  { id, state, wa_id, at, error? }             written by the daemon only
//     state: sending -> sent | failed (retried with the same wa_id) | gave_up
//            sending with no later mark at start = crashed mid-send -> unknown, never resent
//
// Source contract
//   start({ onOpen, onMessages(list, { live }), getText(wa_id) })   isOpen()   newId()
//   send(chat, text, wa_id) -> Promise                              stop()
import {
  statePaths, ensureStateDir, readJsonl, repairTail, appendJsonl, readJson, writeJsonAtomic,
} from './store.js'

const iso = (ms) => new Date(ms).toISOString()

export function createWatcher({
  dir,
  chat,
  source,
  deliver,
  log = () => {},
  now = Date.now,
  historySlackSec = 600,
  pollMs = 1000,
  retryMs = 2000,
  maxRetryMs = 30000,
  maxSendAttempts = 3,
}) {
  const p = statePaths(dir)
  ensureStateDir(dir)

  let stopped = false
  let stopResolve
  const stopP = new Promise((r) => (stopResolve = r))
  const sleep = (ms) =>
    new Promise((r) => {
      const t = setTimeout(r, ms)
      stopP.then(() => {
        clearTimeout(t)
        r()
      })
    })
  let wakeResolve
  let wakeP = new Promise((r) => (wakeResolve = r))
  const wake = () => {
    wakeResolve()
    wakeP = new Promise((r) => (wakeResolve = r))
  }

  // Intake state. inbox.jsonl is the source of truth; the cursor's intake
  // fields are re-derived from it, since a crash can land between the two.
  repairTail(p.inbox)
  const inbox = readJsonl(p.inbox).records.sort((a, b) => a.seq - b.seq)
  const seen = new Set(inbox.map((r) => r.wa_id))
  const cursor = readJson(p.cursor) ?? {
    last_wa_id: null,
    last_sent_at: iso(now()),
    last_seen_at: null,
    delivered_seq: 0,
  }
  const lastRec = inbox.at(-1)
  if (lastRec) {
    cursor.last_wa_id = lastRec.wa_id
    cursor.last_seen_at = lastRec.seen_at
    for (const r of inbox) if (r.sent_at > cursor.last_sent_at) cursor.last_sent_at = r.sent_at
  }
  cursor.delivered_seq = Math.min(cursor.delivered_seq, lastRec?.seq ?? 0)
  writeJsonAtomic(p.cursor, cursor)

  // History sync can replay old chat. Only history at or after this floor is
  // taken: the first-run start time while the inbox is empty, else the newest
  // ingested message minus a slack for late chunks. Live upserts skip the floor.
  let floorSec = 0
  const resetFloor = () => {
    const base = Date.parse(cursor.last_sent_at) / 1000
    floorSec = inbox.length ? base - historySlackSec : base
  }
  resetFloor()

  function ingest(list, { live = true } = {}) {
    if (stopped) return 0
    const fresh = list
      .filter((m) => m && m.chats.includes(chat) && !ownIds.has(m.wa_id))
      .filter((m) => live || m.sent_at_sec >= floorSec)
      .sort((a, b) => a.sent_at_sec - b.sent_at_sec)
    let added = 0
    for (const m of fresh) {
      if (seen.has(m.wa_id)) continue
      const rec = {
        seq: (inbox.at(-1)?.seq ?? 0) + 1,
        wa_id: m.wa_id,
        chat,
        sender: m.sender,
        sender_name: m.sender_name,
        sent_at: iso(m.sent_at_sec * 1000),
        seen_at: iso(now()),
        text: m.text,
        from_me: m.from_me,
      }
      appendJsonl(p.inbox, rec)
      inbox.push(rec)
      seen.add(rec.wa_id)
      added++
      cursor.last_wa_id = rec.wa_id
      cursor.last_seen_at = rec.seen_at
      if (rec.sent_at > cursor.last_sent_at) cursor.last_sent_at = rec.sent_at
    }
    if (added) {
      writeJsonAtomic(p.cursor, cursor)
      log(`ingested ${added} message(s), inbox now at seq ${inbox.at(-1).seq}`)
      wake()
    }
    return added
  }

  // Outbox state, folded from the daemon's own append-only mark log.
  repairTail(p.sent)
  const marks = new Map()
  const ownIds = new Set()
  const textById = new Map()
  const applyMark = (m) => {
    const prev = marks.get(m.id)
    marks.set(m.id, {
      state: m.state,
      wa_id: m.wa_id ?? prev?.wa_id,
      attempts: (prev?.attempts ?? 0) + (m.state === 'sending' ? 1 : 0),
    })
    if (m.wa_id) ownIds.add(m.wa_id)
  }
  const mark = (id, state, wa_id, extra = {}) => {
    const m = { id, state, wa_id, at: iso(now()), ...extra }
    appendJsonl(p.sent, m)
    applyMark(m)
  }
  for (const m of readJsonl(p.sent).records) applyMark(m)
  for (const [id, m] of marks) {
    if (m.state !== 'sending') continue
    log(`outbox ${id}: daemon stopped mid-send; marking unknown and NOT resending`)
    mark(id, 'unknown', m.wa_id, { error: 'daemon stopped mid-send' })
  }

  let outboxPos = 0
  const pending = []
  function readOutbox() {
    const { records, end } = readJsonl(p.outbox, outboxPos)
    outboxPos = end
    for (const r of records) {
      if (typeof r?.id !== 'string' || typeof r?.text !== 'string' || !r.text.trim()) {
        log(`outbox: skipping malformed request ${JSON.stringify(r)}`)
        continue
      }
      const sentAs = marks.get(r.id)?.wa_id
      if (sentAs) textById.set(sentAs, r.text)
      pending.push(r)
    }
  }
  const sendable = (r) => {
    const m = marks.get(r.id)
    return !m || (m.state === 'failed' && m.attempts < maxSendAttempts)
  }

  async function outboxLoop() {
    while (!stopped) {
      readOutbox()
      while (pending.length && !sendable(pending[0])) pending.shift()
      const req = pending[0]
      if (!req || !source.isOpen()) {
        await sleep(pollMs)
        continue
      }
      const wa_id = marks.get(req.id)?.wa_id ?? source.newId()
      textById.set(wa_id, req.text)
      mark(req.id, 'sending', wa_id)
      try {
        await source.send(chat, req.text, wa_id)
        if (stopped) return
        mark(req.id, 'sent', wa_id)
        log(`outbox ${req.id}: sent as ${wa_id}`)
      } catch (e) {
        if (stopped) return
        const gaveUp = marks.get(req.id).attempts >= maxSendAttempts
        mark(req.id, gaveUp ? 'gave_up' : 'failed', wa_id, { error: String(e?.message ?? e) })
        log(`outbox ${req.id}: send failed (${e?.message ?? e})${gaveUp ? '; giving up' : '; will retry'}`)
        await sleep(retryMs)
      }
    }
  }

  async function deliveryLoop() {
    let backoff = retryMs
    while (!stopped) {
      const next = inbox.find((r) => r.seq > cursor.delivered_seq)
      if (!next) {
        await Promise.race([wakeP, stopP])
        continue
      }
      try {
        await deliver(next)
        if (stopped) return
        cursor.delivered_seq = next.seq
        writeJsonAtomic(p.cursor, cursor)
        log(`delivered seq ${next.seq}`)
        backoff = retryMs
      } catch (e) {
        if (stopped) return
        log(`delivery of seq ${next.seq} failed: ${e?.message ?? e}; retrying in ${backoff} ms`)
        await sleep(backoff)
        backoff = Math.min(backoff * 2, maxRetryMs)
      }
    }
  }

  let loops = null
  return {
    async start() {
      await source.start({
        onOpen: resetFloor,
        onMessages: ingest,
        getText: (id) => textById.get(id),
      })
      loops = Promise.all([deliveryLoop(), outboxLoop()])
      return loops
    },
    // Stops all disk writes at once, like a crash at the current await point.
    stop() {
      stopped = true
      stopResolve()
      source.stop?.()
      return loops
    },
    ingest,
    status: () => ({
      cursor: { ...cursor },
      inbox_seq: inbox.at(-1)?.seq ?? 0,
      undelivered: inbox.filter((r) => r.seq > cursor.delivered_seq).length,
      outbox: Object.fromEntries([...marks].map(([id, m]) => [id, m.state])),
    }),
  }
}
