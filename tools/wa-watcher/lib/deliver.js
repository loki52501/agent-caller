// Delivery: turn an InboxRecord into one line for the agent and hand it over.
// A deliver function resolves only once the hand-over succeeded; anything else
// throws, and the core keeps the message for the next try.
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { appendLine, repairTail } from './store.js'

// One message, one line. Newlines become a literal backslash-n so the text
// cannot submit early in a terminal or split a queue line; tabs become spaces;
// other control characters (escape sequences included) are dropped.
const NEWLINE = new RegExp(`\\r\\n|[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]`, 'g')
export function oneLine(s) {
  return String(s ?? '')
    .replace(NEWLINE, '\\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
}

export function formatLine(rec, maxChars = Infinity) {
  const head = `[WA ${oneLine(rec.sender_name)} ${rec.sent_at.replace(/\.\d{3}Z$/, 'Z')}] `
  const body = oneLine(rec.text)
  if (head.length + body.length <= maxChars) return head + body
  const tail = ` ...[truncated; full text in inbox.jsonl seq ${rec.seq}]`
  let cut = body.slice(0, Math.max(0, maxChars - head.length - tail.length))
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1)
  return head + cut + tail
}

// queue.md gets "#<seq> [WA <sender_name> <sent_at>] <text>" per message. The
// daemon is its only writer and never writes a seq that is already there, so
// a crash between the append and the cursor update cannot duplicate a line.
export function fileDeliverer(queuePath) {
  repairTail(queuePath)
  let lastSeq = 0
  if (fs.existsSync(queuePath)) {
    for (const m of fs.readFileSync(queuePath, 'utf8').matchAll(/^#(\d+) /gm)) {
      lastSeq = Math.max(lastSeq, Number(m[1]))
    }
  }
  return async (rec) => {
    if (rec.seq <= lastSeq) return
    appendLine(queuePath, `#${rec.seq} ${formatLine(rec)}`)
    lastSeq = rec.seq
  }
}

// Runs `orca <args>` without a shell (message text is never shell-parsed) and
// returns its JSON envelope, or a synthetic { ok: false } one.
export function runOrca(bin = 'orca') {
  return (args) =>
    new Promise((resolve) => {
      execFile(bin, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        for (const out of [stdout, stderr]) {
          try {
            return resolve(JSON.parse(out))
          } catch {
            // not JSON; try the other stream
          }
        }
        resolve({
          ok: false,
          error: {
            code: err?.code === 'ENOENT' ? 'orca_not_found' : 'bad_output',
            message: String(stderr || stdout || err?.message || '').slice(0, 500),
          },
        })
      })
    })
}

// The send receipt is only documented as carrying `accepted`; look a few
// levels down rather than pin one envelope shape.
function findAccepted(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return undefined
  if (typeof obj.accepted === 'boolean') return obj.accepted
  for (const v of Object.values(obj)) {
    const found = findAccepted(v, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

// Wait until the agent pane is idle, type the line with Enter, and count
// `accepted: true` as delivered. The settle pause gives the agent time to
// start its turn, so the next idle check does not pass before it begins.
export function orcaDeliverer({
  terminal,
  run = runOrca(),
  maxChars = 4000,
  idleTimeoutMs = 60000,
  settleMs = 5000,
  log = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  return async (rec) => {
    for (let checks = 1; ; checks++) {
      const r = await run(['terminal', 'wait', '--terminal', terminal, '--for', 'tui-idle', '--timeout-ms', String(idleTimeoutMs), '--json'])
      if (r?.ok) break
      if (r?.error?.code !== 'timeout') {
        throw new Error(`orca terminal wait: ${r?.error?.code ?? 'error'} ${r?.error?.message ?? ''}`.trim())
      }
      if (checks % 5 === 0) log(`seq ${rec.seq}: agent pane still busy after ${checks} idle checks`)
    }
    const receipt = await run(['terminal', 'send', '--terminal', terminal, '--text', formatLine(rec, maxChars), '--enter', '--json'])
    if (findAccepted(receipt) !== true) {
      throw new Error(`orca terminal send not accepted: ${receipt?.error?.code ?? JSON.stringify(receipt).slice(0, 300)}`)
    }
    await sleep(settleMs)
  }
}
