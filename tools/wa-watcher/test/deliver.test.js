import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { formatLine, fileDeliverer, orcaDeliverer, runOrca } from '../lib/deliver.js'
import { createWatcher } from '../lib/core.js'
import { CHAT, T0, tmpDir, read, msg, fakeSource, waitFor } from './helpers.js'

const rec = (seq, text, extra = {}) => ({
  seq, wa_id: `W${seq}`, chat: CHAT, sender: 's', sender_name: 'Alice', from_me: false,
  sent_at: '2026-12-13T18:04:05.000Z', seen_at: '2026-12-13T18:04:06.000Z', text, ...extra,
})

describe('formatting', () => {
  test('header is "[WA <sender_name> <sent_at>] " and multi-line text stays on one line', () => {
    const line = formatLine(rec(1, 'line one\nline two\r\nline three\ttabbed\u001b[31m'))
    assert.equal(line, '[WA Alice 2026-12-13T18:04:05Z] line one\\nline two\\nline three tabbed[31m')
    assert.ok(!/[\r\n\u001b]/.test(line))
  })

  test('long text is cut to the limit with a pointer to the full text', () => {
    const line = formatLine(rec(7, 'x'.repeat(10000)), 200)
    assert.equal(line.length, 200)
    assert.ok(line.endsWith('...[truncated; full text in inbox.jsonl seq 7]'))
  })
})

describe('file mode', () => {
  test('appends one "#seq" line per message and never writes a seq twice, even across restarts', async () => {
    const dir = tmpDir()
    const q = path.join(dir, 'queue.md')
    const d1 = fileDeliverer(q)
    await d1(rec(1, 'hello\nthere'))
    await d1(rec(2, 'second'))
    await d1(rec(2, 'second'))
    fs.appendFileSync(q, '#3 [WA Alice 2026-12-13T18:04') // torn by a crash
    const d2 = fileDeliverer(q)
    await d2(rec(2, 'second'))
    await d2(rec(3, 'third'))
    assert.equal(read(q), [
      '#1 [WA Alice 2026-12-13T18:04:05Z] hello\\nthere',
      '#2 [WA Alice 2026-12-13T18:04:05Z] second',
      '#3 [WA Alice 2026-12-13T18:04:05Z] third',
      '',
    ].join('\n'))
  })
})

// Fake orca CLI: answers `terminal wait` from a script, records every call.
function fakeOrca({ busyChecks = 0, accepted = true, waitError = null } = {}) {
  const calls = []
  let busy = busyChecks
  const run = async (args) => {
    calls.push(args)
    if (args[1] === 'wait') {
      if (waitError) return { ok: false, error: { code: waitError } }
      if (busy-- > 0) return { ok: false, error: { code: 'timeout', message: 'timeout' } }
      return { ok: true, result: {} }
    }
    if (args[1] === 'send') return { ok: true, result: { accepted, requestId: 'r1', stages: ['input_accepted'] } }
    return { ok: false, error: { code: 'unexpected' } }
  }
  return { calls, run }
}
const noSleep = async () => {}

describe('orca mode', () => {
  test('waits for the agent pane to be idle, then sends the exact command', async () => {
    const orca = fakeOrca({ busyChecks: 2 })
    const deliver = orcaDeliverer({ terminal: 'term_x', run: orca.run, sleep: noSleep, idleTimeoutMs: 1000 })
    await deliver(rec(1, 'ship it?\nyes'))
    assert.deepEqual(orca.calls, [
      ['terminal', 'wait', '--terminal', 'term_x', '--for', 'tui-idle', '--timeout-ms', '1000', '--json'],
      ['terminal', 'wait', '--terminal', 'term_x', '--for', 'tui-idle', '--timeout-ms', '1000', '--json'],
      ['terminal', 'wait', '--terminal', 'term_x', '--for', 'tui-idle', '--timeout-ms', '1000', '--json'],
      ['terminal', 'send', '--terminal', 'term_x', '--text', '[WA Alice 2026-12-13T18:04:05Z] ship it?\\nyes', '--enter', '--json'],
    ])
  })

  test('a receipt without accepted: true is a failed delivery', async () => {
    const orca = fakeOrca({ accepted: false })
    const deliver = orcaDeliverer({ terminal: 'term_x', run: orca.run, sleep: noSleep })
    await assert.rejects(deliver(rec(1, 'hi')), /not accepted/)
  })

  test('a wait error other than timeout fails without sending', async () => {
    const orca = fakeOrca({ waitError: 'terminal_handle_stale' })
    const deliver = orcaDeliverer({ terminal: 'term_x', run: orca.run, sleep: noSleep })
    await assert.rejects(deliver(rec(1, 'hi')), /terminal_handle_stale/)
    assert.ok(orca.calls.every((c) => c[1] !== 'send'))
  })

  test('through the watcher, every send is preceded by its own idle wait, oldest first', async (t) => {
    const dir = tmpDir()
    const orca = fakeOrca()
    const src = fakeSource()
    const deliver = orcaDeliverer({ terminal: 'term_x', run: orca.run, sleep: noSleep })
    const w = createWatcher({ dir, chat: CHAT, source: src, deliver, now: () => T0 * 1000, pollMs: 5, retryMs: 5 })
    t.after(() => w.stop())
    w.start()
    src.push([msg('b', T0 + 2, 'two'), msg('a', T0 + 1, 'one'), msg('c', T0 + 3, 'three')])
    await waitFor(() => orca.calls.filter((c) => c[1] === 'send').length === 3)
    w.stop()
    const seq = orca.calls.map((c) => (c[1] === 'send' ? `send:${c[5].split('] ')[1]}` : 'wait'))
    assert.deepEqual(seq, ['wait', 'send:one', 'wait', 'send:two', 'wait', 'send:three'])
  })

  test('message text reaches the child process intact (no shell, quotes and unicode survive)', async () => {
    // Node stands in for the orca binary: it echoes its argv back as the JSON envelope.
    const echo = runOrca(process.execPath)
    const text = `[WA Bøb 2026-12-13T18:04:05Z] "quoted" 'single' $HOME %PATH% & | > ; \\back\\ emoji 🚀 \\n`
    const out = await echo(['-e', 'process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(1) }))', '--', '--text', text])
    assert.equal(out.ok, true)
    assert.deepEqual(out.argv, ['--text', text])
  })
})
