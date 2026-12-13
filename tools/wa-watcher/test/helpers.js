import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CHAT = '120363000000000001@g.us'
export const T0 = 1_800_000_000 // seconds; the fake clock starts here

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-watcher-test-'))
export const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
export const jsonl = (file) => read(file).split('\n').filter(Boolean).map((l) => JSON.parse(l))

// Incoming record as the Baileys adapter would produce it.
export const msg = (id, sec, text = `text ${id}`, extra = {}) => ({
  wa_id: id,
  chats: [CHAT],
  from_me: false,
  sender: '15550001111@s.whatsapp.net',
  sender_name: 'Alice',
  sent_at_sec: sec,
  text,
  ...extra,
})

// Stands in for the WhatsApp socket. Like Baileys (emitOwnEvents), a send
// echoes back as an incoming from_me message with the same id.
export function fakeSource({ open = true } = {}) {
  let n = 0
  const src = {
    open,
    sends: [],
    failNext: 0,
    hangSends: false,
    h: null,
    start(h) {
      src.h = h
      if (src.open) h.onOpen?.()
    },
    isOpen: () => src.open,
    newId: () => `OUT${++n}`,
    async send(chat, text, id) {
      src.sends.push({ chat, text, id })
      if (src.failNext > 0) {
        src.failNext--
        throw new Error('socket closed')
      }
      src.h.onMessages([msg(id, T0 + 1000, text, { from_me: true, sender: 'me', sender_name: 'me' })], { live: true })
      if (src.hangSends) await new Promise(() => {})
    },
    push: (list, live = true) => src.h.onMessages(list, { live }),
    stop() {},
  }
  return src
}

export function recorder() {
  const got = []
  const deliver = async (rec) => {
    got.push(rec)
  }
  return { got, deliver }
}

export async function waitFor(cond, ms = 3000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

export const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms))
