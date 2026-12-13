// File primitives for the state dir. Every write either completes or leaves a
// state the next start recognizes: appends end in '\n' (a torn tail is dropped
// by its owner), and cursor.json is replaced by temp file + rename.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const TOOL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// Default: two levels above the tool folder, i.e. <repo>/.wa when the tool
// lives at <repo>/tools/wa-watcher.
export function resolveStateDir(env = process.env) {
  return path.resolve(env.WA_STATE_DIR || path.join(TOOL_DIR, '..', '..', '.wa'))
}

export function statePaths(dir) {
  return {
    dir,
    auth: path.join(dir, 'auth'),
    inbox: path.join(dir, 'inbox.jsonl'),
    cursor: path.join(dir, 'cursor.json'),
    outbox: path.join(dir, 'outbox.jsonl'),
    sent: path.join(dir, 'outbox.sent.jsonl'),
    queue: path.join(dir, 'queue.md'),
    lock: path.join(dir, 'watcher.lock'),
  }
}

// The state dir holds the WhatsApp session. A '*' .gitignore inside it keeps
// git away from it wherever it lives.
export function ensureStateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ignore = path.join(dir, '.gitignore')
  if (!fs.existsSync(ignore)) {
    fs.writeFileSync(ignore, '# WhatsApp session and chat log. Never commit.\n*\n')
  }
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file)
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}

// Complete lines only, starting at byte `from`. A fragment after the last '\n'
// is left for later; a line that does not parse is skipped.
export function readJsonl(file, from = 0) {
  const buf = readOrNull(file)
  if (!buf) return { records: [], end: 0 }
  const end = buf.lastIndexOf(0x0a) + 1
  const records = []
  if (end > from) {
    for (const line of buf.subarray(from, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // torn or hand-edited line
      }
    }
  }
  return { records, end: Math.max(end, from) }
}

// Owner-only: drop a torn fragment a crash left after the last '\n'.
export function repairTail(file) {
  const buf = readOrNull(file)
  if (!buf) return
  const end = buf.lastIndexOf(0x0a) + 1
  if (end !== buf.length) fs.truncateSync(file, end)
}

export function appendLine(file, line) {
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, line + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export const appendJsonl = (file, obj) => appendLine(file, JSON.stringify(obj))

export function readJson(file) {
  const buf = readOrNull(file)
  return buf ? JSON.parse(buf.toString('utf8')) : null
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp'
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  // Windows refuses to replace a file another process has open for a moment.
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(tmp, file)
    } catch (e) {
      if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
      pause(25)
    }
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// One process per state dir: two sockets on one session knock each other off.
// A lock whose pid is gone is stale and is taken over.
export function acquireLock(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
      return () => {
        try {
          if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file)
        } catch {
          // already gone
        }
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const pid = Number(fs.readFileSync(file, 'utf8'))
      if (pid && pidAlive(pid)) {
        throw new Error(`another wa-watcher (pid ${pid}) is using this state dir; stop it first`)
      }
      fs.rmSync(file, { force: true })
    }
  }
  throw new Error(`could not take the lock ${file}`)
}
