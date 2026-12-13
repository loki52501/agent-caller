import { test, describe, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createWatcher } from '../lib/core.js'
import { fileDeliverer } from '../lib/deliver.js'
import { statePaths } from '../lib/store.js'
import { CHAT, T0, tmpDir, read, jsonl, msg, fakeSource, recorder, waitFor, settle } from './helpers.js'

const SEND_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'send.js')
const hang = () => new Promise(() => {})

// A failed assertion must not leave a polling watcher alive.
const running = []
afterEach(() => {
  for (const w of running.splice(0)) w.stop()
})

function start(dir, { source = fakeSource(), deliver = recorder().deliver } = {}) {
  const w = createWatcher({
    dir, chat: CHAT, source, deliver, now: () => T0 * 1000, pollMs: 5, retryMs: 5, maxRetryMs: 20,
  })
  w.start()
  running.push(w)
  return w
}
const ids = (list) => list.map((r) => r.wa_id)
const inboxIds = (dir) => ids(jsonl(statePaths(dir).inbox))
const cursorOf = (dir) => JSON.parse(read(statePaths(dir).cursor))
const sendCli = (dir, text) =>
  execFileSync(process.execPath, [SEND_JS, text], { env: { ...process.env, WA_STATE_DIR: dir }, encoding: 'utf8' })

describe('intake dedupe', () => {
  test('each wa_id is stored and delivered once across batches, history replays and restarts', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    src.push([msg('A', T0 + 1), msg('A', T0 + 1), msg('B', T0 + 2)])
    src.push([msg('A', T0 + 1)])
    src.push([msg('B', T0 + 2), msg('C', T0 + 3)], false)
    await waitFor(() => rec.got.length === 3)
    w.stop()

    const src2 = fakeSource()
    const rec2 = recorder()
    const w2 = start(dir, { source: src2, deliver: rec2.deliver })
    src2.push([msg('A', T0 + 1), msg('B', T0 + 2), msg('C', T0 + 3)])
    src2.push([msg('C', T0 + 3)], false)
    await settle()
    w2.stop()

    assert.deepEqual(inboxIds(dir), ['A', 'B', 'C'])
    assert.deepEqual(jsonl(statePaths(dir).inbox).map((r) => r.seq), [1, 2, 3])
    assert.deepEqual(ids(rec.got), ['A', 'B', 'C'])
    assert.deepEqual(rec2.got, [])
  })

  test('other chats and the daemon\'s own sends are ignored; messages typed on the phone are delivered as "me"', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    sendCli(dir, 'agent reply')
    await waitFor(() => src.sends.length === 1)
    src.push([
      msg('other', T0 + 1, 'wrong chat', { chats: ['15550009999@s.whatsapp.net'] }),
      msg('phone', T0 + 2, 'typed on my phone', { from_me: true, sender: 'me', sender_name: 'me' }),
      msg(src.sends[0].id, T0 + 3, 'agent reply', { from_me: true }),
    ])
    await waitFor(() => rec.got.length === 1)
    await settle()
    w.stop()

    assert.deepEqual(ids(rec.got), ['phone'])
    assert.equal(rec.got[0].from_me, true)
    assert.equal(rec.got[0].sender_name, 'me')
    assert.deepEqual(inboxIds(dir), ['phone'])
  })

  test('a 1:1 chat is matched through its alternate (LID/PN) jid', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    src.push([msg('L', T0 + 1, 'via lid', { chats: ['123456789@lid', CHAT] })])
    await waitFor(() => rec.got.length === 1)
    w.stop()
    assert.equal(rec.got[0].chat, CHAT)
  })

  test('history older than the first start is skipped; live messages are taken whatever their timestamp', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    src.push([msg('ancient', T0 - 86400), msg('fresh', T0 + 5)], false)
    src.push([msg('skewed', T0 - 3600)])
    await waitFor(() => rec.got.length === 2)
    await settle()
    w.stop()
    assert.deepEqual(ids(rec.got), ['fresh', 'skewed'])
  })
})

describe('cursor resume after a simulated crash', () => {
  test('crash before the inbox append: catch-up after restart brings the message in once', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    src.push([msg('M1', T0 + 1)])
    await waitFor(() => rec.got.length === 1)
    w.stop() // M2 is sent in the chat while we are down

    const src2 = fakeSource()
    const rec2 = recorder()
    const w2 = start(dir, { source: src2, deliver: rec2.deliver })
    src2.push([msg('M2', T0 + 2)]) // server offline queue ('append' upsert)
    src2.push([msg('M1', T0 + 1), msg('M2', T0 + 2)], false) // history sync overlap
    await waitFor(() => rec2.got.length === 1)
    await settle()
    w2.stop()
    assert.deepEqual(ids(rec2.got), ['M2'])
    assert.deepEqual(inboxIds(dir), ['M1', 'M2'])
  })

  test('crash mid inbox append: the torn line is dropped and the message re-ingested once', async () => {
    const dir = tmpDir()
    const p = statePaths(dir)
    const src = fakeSource()
    const rec = recorder()
    const w = start(dir, { source: src, deliver: rec.deliver })
    src.push([msg('M1', T0 + 1), msg('M2', T0 + 2)])
    await waitFor(() => rec.got.length === 2)
    w.stop()
    fs.appendFileSync(p.inbox, '{"seq":3,"wa_id":"M3","chat":"1203') // power cut

    const src2 = fakeSource()
    const rec2 = recorder()
    const w2 = start(dir, { source: src2, deliver: rec2.deliver })
    src2.push([msg('M3', T0 + 3)], false)
    await waitFor(() => rec2.got.length === 1)
    w2.stop()
    assert.deepEqual(ids(rec2.got), ['M3'])
    assert.deepEqual(jsonl(p.inbox).map((r) => [r.seq, r.wa_id]), [[1, 'M1'], [2, 'M2'], [3, 'M3']])
  })

  test('crash between inbox append and cursor write: no duplicate, cursor catches up from the inbox', async () => {
    const dir = tmpDir()
    const p = statePaths(dir)
    const src = fakeSource()
    const got = []
    const w = start(dir, {
      source: src,
      deliver: async (r) => {
        if (r.wa_id === 'M2') await hang()
        got.push(r)
      },
    })
    src.push([msg('M1', T0 + 1)])
    await waitFor(() => got.length === 1)
    await settle()
    const cursorBeforeM2 = read(p.cursor)
    src.push([msg('M2', T0 + 2)])
    await settle()
    w.stop()
    fs.writeFileSync(p.cursor, cursorBeforeM2) // the cursor write for M2 never happened

    const src2 = fakeSource()
    const rec2 = recorder()
    const w2 = start(dir, { source: src2, deliver: rec2.deliver })
    src2.push([msg('M2', T0 + 2)])
    await waitFor(() => rec2.got.length === 1)
    w2.stop()
    assert.deepEqual(inboxIds(dir), ['M1', 'M2'])
    assert.deepEqual(ids(rec2.got), ['M2'])
    const c = cursorOf(dir)
    assert.equal(c.last_wa_id, 'M2')
    assert.equal(c.last_sent_at, new Date((T0 + 2) * 1000).toISOString())
    assert.equal(c.delivered_seq, 2)
  })

  test('crash during delivery: the message is delivered again after restart and nothing is skipped', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const attempts = []
    const w = start(dir, {
      source: src,
      deliver: async (r) => {
        attempts.push(r.wa_id)
        await hang()
      },
    })
    src.push([msg('M1', T0 + 1), msg('M2', T0 + 2)])
    await waitFor(() => attempts.length === 1)
    w.stop()
    assert.equal(cursorOf(dir).delivered_seq, 0)

    const rec2 = recorder()
    const w2 = start(dir, { deliver: rec2.deliver })
    await waitFor(() => rec2.got.length === 2)
    w2.stop()
    assert.deepEqual(ids(rec2.got), ['M1', 'M2'])
    assert.equal(cursorOf(dir).delivered_seq, 2)
  })

  test('crash after delivery, before the cursor rename: a stale temp file is ignored and file mode writes no duplicate line', async () => {
    const dir = tmpDir()
    const p = statePaths(dir)
    const src = fakeSource()
    const w = start(dir, { source: src, deliver: fileDeliverer(p.queue) })
    src.push([msg('M1', T0 + 1)])
    await waitFor(() => cursorOf(dir).delivered_seq === 1)
    w.stop()
    // M2 reached queue.md, then the process died with cursor.json.tmp half written.
    fs.appendFileSync(p.inbox, JSON.stringify({
      seq: 2, wa_id: 'M2', chat: CHAT, sender: 's', sender_name: 'Bob', sent_at: new Date((T0 + 2) * 1000).toISOString(),
      seen_at: new Date(T0 * 1000).toISOString(), text: 'second', from_me: false,
    }) + '\n')
    fs.appendFileSync(p.queue, '#2 [WA Bob 2027-01-15T08:00:02Z] second\n')
    fs.writeFileSync(p.cursor + '.tmp', '{"delivered_seq": 2, "last_wa')

    const w2 = start(dir, { deliver: fileDeliverer(p.queue) })
    await waitFor(() => cursorOf(dir).delivered_seq === 2)
    w2.stop()
    const lines = read(p.queue).trim().split('\n')
    assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['#1', '#2'])
  })
})

describe('delivery ordering', () => {
  test('one message at a time, oldest first, including messages that arrive mid-delivery', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const events = []
    let inFlight = 0
    let maxInFlight = 0
    const w = start(dir, {
      source: src,
      deliver: async (r) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        events.push(`start ${r.wa_id}`)
        await settle(20)
        events.push(`end ${r.wa_id}`)
        inFlight--
      },
    })
    src.push([msg('c', T0 + 30), msg('a', T0 + 10), msg('b', T0 + 20)])
    await waitFor(() => events.length === 1)
    src.push([msg('d', T0 + 40)])
    await waitFor(() => events.length === 8)
    w.stop()
    assert.equal(maxInFlight, 1)
    assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start d', 'end d'])
  })

  test('a failing delivery is retried and holds back later messages', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const tries = []
    const w = start(dir, {
      source: src,
      deliver: async (r) => {
        tries.push(r.wa_id)
        if (tries.filter((x) => x === 'a').length < 3) throw new Error('agent pane busy')
      },
    })
    src.push([msg('a', T0 + 1), msg('b', T0 + 2)])
    await waitFor(() => tries.includes('b'))
    w.stop()
    assert.deepEqual(tries, ['a', 'a', 'a', 'b'])
  })
})

describe('outbox', () => {
  test('each request is sent once, in order, and not again after a restart', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    const w = start(dir, { source: src })
    sendCli(dir, 'first line\nsecond line')
    sendCli(dir, 'two')
    await waitFor(() => src.sends.length === 2)
    await settle()
    w.stop()
    assert.deepEqual(src.sends.map((s) => s.text), ['first line\nsecond line', 'two'])
    assert.ok(src.sends.every((s) => s.chat === CHAT))

    const src2 = fakeSource()
    const w2 = start(dir, { source: src2 })
    await settle(100)
    w2.stop()
    assert.deepEqual(src2.sends, [])
  })

  test('crash mid-send: the request is marked unknown and never resent', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    src.hangSends = true
    const w = start(dir, { source: src })
    sendCli(dir, 'maybe sent')
    await waitFor(() => src.sends.length === 1)
    w.stop()

    const src2 = fakeSource()
    const w2 = start(dir, { source: src2 })
    sendCli(dir, 'after restart')
    await waitFor(() => src2.sends.length === 1)
    await settle(100)
    const st = w2.status()
    w2.stop()
    assert.deepEqual(src2.sends.map((s) => s.text), ['after restart'])
    assert.deepEqual(Object.values(st.outbox).sort(), ['sent', 'unknown'])
  })

  test('a send that throws is retried with the same message id and then sent once', async () => {
    const dir = tmpDir()
    const src = fakeSource()
    src.failNext = 1
    const w = start(dir, { source: src })
    sendCli(dir, 'flaky')
    await waitFor(() => src.sends.length === 2)
    await settle(100)
    w.stop()
    assert.equal(src.sends.length, 2)
    assert.equal(src.sends[0].id, src.sends[1].id)
    const states = jsonl(statePaths(dir).sent).map((m) => m.state)
    assert.deepEqual(states, ['sending', 'failed', 'sending', 'sent'])
  })

  test('nothing is sent while the socket is closed', async () => {
    const dir = tmpDir()
    const src = fakeSource({ open: false })
    const w = start(dir, { source: src })
    sendCli(dir, 'wait for me')
    await settle(100)
    assert.equal(src.sends.length, 0)
    src.open = true
    await waitFor(() => src.sends.length === 1)
    w.stop()
  })

  test('a torn line left by a crashed send.js does not block later requests', async () => {
    const dir = tmpDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(statePaths(dir).outbox, '{"id":"x","text":"half wri')
    sendCli(dir, 'after crash')
    const src = fakeSource()
    const w = start(dir, { source: src })
    await waitFor(() => src.sends.length === 1)
    await settle(50)
    w.stop()
    assert.deepEqual(src.sends.map((s) => s.text), ['after crash'])
  })
})
