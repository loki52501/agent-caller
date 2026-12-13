// The Baileys boundary: WAMessage-shaped objects in, core Incoming records out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toIncoming } from '../lib/wa.js'

const GROUP = '120363000000000001@g.us'
const wa = (message, key = {}, extra = {}) => ({
  key: { remoteJid: GROUP, id: 'ID1', fromMe: false, participant: '15550001111@s.whatsapp.net', ...key },
  message,
  messageTimestamp: 1800000000,
  pushName: 'Alice',
  ...extra,
})

test('plain and extended text from a group member', () => {
  assert.deepEqual(toIncoming(wa({ conversation: 'hi' })), {
    wa_id: 'ID1', chats: [GROUP], from_me: false, sender: '15550001111@s.whatsapp.net',
    sender_name: 'Alice', sent_at_sec: 1800000000, text: 'hi',
  })
  assert.equal(toIncoming(wa({ extendedTextMessage: { text: 'see https://x.dev' } })).text, 'see https://x.dev')
})

test('disappearing-message wrapper is unwrapped', () => {
  const m = wa({ ephemeralMessage: { message: { extendedTextMessage: { text: 'secret' } } } })
  assert.equal(toIncoming(m).text, 'secret')
})

test('media becomes a labelled placeholder with its caption', () => {
  assert.equal(toIncoming(wa({ imageMessage: { caption: 'the bug' } })).text, '[image] the bug')
  assert.equal(toIncoming(wa({ audioMessage: {} })).text, '[audio]')
})

test('own messages are "me"; a 1:1 chat carries both jid forms', () => {
  const m = toIncoming(wa({ conversation: 'from phone' }, {
    remoteJid: '987654321@lid', remoteJidAlt: '15550002222@s.whatsapp.net', fromMe: true, participant: undefined,
  }))
  assert.equal(m.from_me, true)
  assert.equal(m.sender_name, 'me')
  assert.deepEqual(m.chats, ['987654321@lid', '15550002222@s.whatsapp.net'])
})

test('protocol, reaction and empty messages are not chat messages', () => {
  assert.equal(toIncoming(wa({ protocolMessage: { type: 0 } })), null)
  assert.equal(toIncoming(wa({ reactionMessage: { text: '👍' } })), null)
  assert.equal(toIncoming(wa(undefined)), null)
})
