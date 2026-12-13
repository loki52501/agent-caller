// Baileys adapter: the only file that touches the WhatsApp socket. It turns
// WAMessage objects into core Incoming records at the boundary and owns
// connect, QR, and reconnect.
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  normalizeMessageContent,
  getContentType,
  toNumber,
  generateMessageIDV2,
} from 'baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

// Content types that are bookkeeping, not conversation.
const SKIP = new Set([
  'protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'encReactionMessage',
  'pollUpdateMessage', 'keepInChatMessage', 'editedMessage', 'pinInChatMessage',
])
const LABEL = {
  imageMessage: 'image', videoMessage: 'video', ptvMessage: 'video note', audioMessage: 'audio',
  documentMessage: 'document', stickerMessage: 'sticker', locationMessage: 'location',
  liveLocationMessage: 'live location', contactMessage: 'contact', contactsArrayMessage: 'contacts',
  pollCreationMessage: 'poll', pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll',
}

// WAMessage -> Incoming, or null for anything that is not a chat message.
// Non-text messages become "[image] caption" style placeholders.
export function toIncoming(msg) {
  const key = msg?.key
  const content = normalizeMessageContent(msg?.message)
  const type = getContentType(content)
  if (!key?.id || !key.remoteJid || !type || SKIP.has(type)) return null
  const body = content[type]
  let text
  if (type === 'conversation') text = content.conversation
  else if (type === 'extendedTextMessage') text = body?.text
  else {
    const extra = body?.caption || body?.name || body?.displayName || body?.fileName || ''
    text = `[${LABEL[type] ?? type}]${extra ? ' ' + extra : ''}`
  }
  if (!text) return null
  const fromMe = Boolean(key.fromMe)
  const sender = fromMe ? 'me' : key.participant || key.remoteJid
  return {
    wa_id: key.id,
    chats: [key.remoteJid, key.remoteJidAlt].filter(Boolean),
    from_me: fromMe,
    sender,
    sender_name: fromMe ? 'me' : msg.pushName || sender.split('@')[0],
    sent_at_sec: toNumber(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
    text,
  }
}

const printQr = (qr) => {
  console.error('\nScan this QR in WhatsApp > Settings > Linked devices > Link a device:\n')
  qrcode.generate(qr, { small: true }, (art) => console.error(art))
}

// Source for the core. onHistory gets raw history batches (list-chats uses it).
export function baileysSource({ authDir, logLevel = 'error', log = console.error, onHistory, onQr = printQr }) {
  const logger = pino({ level: logLevel })
  let sock = null
  let open = false
  let stopped = false
  let retries = 0
  let h = null

  const safe = (fn) => (arg) => {
    try {
      fn(arg)
    } catch (e) {
      log(`event handler error: ${e?.stack ?? e}`)
    }
  }
  const incoming = (list) =>
    list.map((m) => {
      try {
        return toIncoming(m)
      } catch (e) {
        log(`could not read message ${m?.key?.id}: ${e?.message}`)
        return null
      }
    })

  function schedule(delay) {
    setTimeout(() => {
      if (!stopped) connect().catch((e) => {
        log(`connect failed: ${e?.message ?? e}`)
        schedule(Math.min(30000, 1000 * 2 ** retries++))
      })
    }, delay)
  }

  async function connect() {
    const { state, saveCreds } = await useMultiFileAuthState(authDir)
    const s = makeWASocket({
      auth: state,
      logger,
      // Leave the phone as the "online" device so it keeps showing notifications.
      markOnlineOnConnect: false,
      // Lets Baileys re-encrypt our own sent text when a recipient asks for a retry.
      getMessage: async (k) => {
        const text = h?.getText?.(k.id)
        return text ? { conversation: text } : undefined
      },
    })
    sock = s
    s.ev.on('creds.update', saveCreds)
    s.ev.on('connection.update', safe((u) => {
      if (u.qr) onQr(u.qr)
      if (u.connection === 'open') {
        open = true
        retries = 0
        log(`connected as ${s.user?.id ?? 'unknown'}`)
        h?.onOpen?.(s)
      }
      if (u.connection !== 'close') return
      open = false
      if (stopped || sock !== s) return
      const code = u.lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        log('WhatsApp logged this device out. Delete the auth folder and scan a new QR.')
        return h?.onFatal?.('logged_out')
      }
      if (code === DisconnectReason.connectionReplaced) {
        log('Another client opened this session (is a second watcher running?). Not reconnecting.')
        return h?.onFatal?.('replaced')
      }
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30000, 1000 * 2 ** retries++)
      log(`connection closed (code ${code ?? 'none'}); reconnecting in ${delay} ms`)
      schedule(delay)
    }))
    // Live and offline-queued messages both arrive here ('notify' and 'append').
    s.ev.on('messages.upsert', safe(({ messages }) => h?.onMessages(incoming(messages), { live: true })))
    // History sync batches: older chat, filtered by the core's floor.
    s.ev.on('messaging-history.set', safe((batch) => {
      h?.onMessages(incoming(batch.messages ?? []), { live: false })
      onHistory?.(batch)
    }))
  }

  return {
    async start(handlers) {
      h = handlers
      await connect()
    },
    isOpen: () => open,
    newId: () => generateMessageIDV2(sock?.user?.id),
    async send(jid, text, id) {
      if (!open || !sock) throw new Error('not connected')
      await sock.sendMessage(jid, { text }, { messageId: id })
    },
    stop() {
      stopped = true
      open = false
      sock?.end(undefined)
    },
  }
}
