// Telegram channel: long-polls the bot API, so it needs no public URL.
// Every inbound message goes through `intercept` before anything else can see it,
// which is how a login reply is typed into a page without reaching a model, a log,
// the store or a trace.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Inbound = { channel: "telegram"; userId: string; text: string; receivedAt: string; ref: MessageRef };
export type MessageRef = { chatId: number; messageId: number };
export type Intercept = (m: { userId: string; text: string; ref?: MessageRef | { smsSid: string } }) => Promise<{ consumed: boolean; reply?: string }>;

export type TelegramDeps = {
  token: string;
  /** Telegram chat id -> our user id. A chat that is not known gets one generic reply. */
  users?: Record<string, string>;
  /** Looked up when a chat is not in `users`, for accounts created by registration. */
  userFor?: (chatId: string) => Promise<string | undefined>;
  /** The chat to message for a user who is not in `users`. */
  chatFor?: (userId: string) => Promise<string | undefined>;
  /** Any message from a chat that belongs to no account. Returns the reply to send; without it the chat gets one generic line. */
  onUnknown?: (chatId: string, text: string, ref: MessageRef) => Promise<string>;
  /** "/start <code>" from a chat nobody owns yet: links the chat to an account. Returns the reply to send. */
  onStart?: (code: string, chatId: string) => Promise<string>;
  /** Called first on every message. A consumed message stops here. */
  intercept?: Intercept;
  /** Everything that was not consumed. The returned text is sent back. */
  onMessage: (m: Inbound) => Promise<string | void>;
  /** Where the last handled update id is kept, so a restart never handles a message twice. */
  offsetFile: string;
  fetch?: typeof fetch;
  pollSeconds?: number;
};

type Update = { update_id: number; message?: { message_id: number; date: number; text?: string; chat: { id: number } } };

/**
 * Model replies come in loose Markdown. Telegram shows that as raw stars and hashes, so turn the common parts into
 * the small HTML set Telegram accepts: bold, italic, code, links, bullets. Everything else is escaped.
 */
export function toTelegramHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => `<a href="${url.replace(/"/g, "%22")}">${label}</a>`)
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])__([^_\n]+)__(?=[\s).,!?]|$)/g, "$1<b>$2</b>")
      .replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
      if (h) return `<b>${inline(h[1].replace(/\*\*/g, ""))}</b>`;
      const b = /^(\s*)[-*]\s+(.*)$/.exec(line);
      if (b) return `${b[1]}• ${inline(b[2])}`;
      return inline(line);
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function createTelegram(deps: TelegramDeps) {
  const http = deps.fetch ?? fetch;
  const api = async (method: string, body: Record<string, unknown>) => {
    const res = await http(`https://api.telegram.org/bot${deps.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
    if (!json.ok) throw new Error(`telegram ${method} failed: ${json.description ?? res.status}`);
    return json.result;
  };

  const send = async (chatId: number, text: string) => {
    // Formatted first; if Telegram refuses the markup, the same words go as plain text, so a message is never lost.
    try {
      await api("sendMessage", { chat_id: chatId, text: toTelegramHtml(text), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch {
      await api("sendMessage", { chat_id: chatId, text });
    }
  };
  const deleteMessage = async (ref: MessageRef) => {
    // Best effort: Telegram refuses for old messages or missing rights, and the reply already asks the user to delete it.
    await api("deleteMessage", { chat_id: ref.chatId, message_id: ref.messageId }).catch(() => {});
  };
  const sendToUser = async (userId: string, text: string) => {
    const known = Object.entries(deps.users ?? {}).find(([, u]) => u === userId)?.[0];
    const chatId = Number(known ?? (await deps.chatFor?.(userId)));
    if (!Number.isFinite(chatId)) throw new Error(`user ${userId} has no Telegram chat`);
    await send(chatId, text);
  };

  const readOffset = () => {
    try {
      return Number(readFileSync(deps.offsetFile, "utf8")) || 0;
    } catch {
      return 0;
    }
  };
  const writeOffset = (n: number) => {
    mkdirSync(dirname(deps.offsetFile), { recursive: true });
    writeFileSync(`${deps.offsetFile}.tmp`, String(n));
    renameSync(`${deps.offsetFile}.tmp`, deps.offsetFile);
  };

  async function handle(u: Update) {
    const m = u.message;
    if (!m?.text) return;
    const ref = { chatId: m.chat.id, messageId: m.message_id };
    const start = /^\/start\s+(\S+)/.exec(m.text.trim());
    if (start && deps.onStart) {
      // The link code is single use, so the message is removed once it has been read.
      await deleteMessage(ref);
      await send(m.chat.id, await deps.onStart(start[1], String(m.chat.id)));
      return;
    }
    const userId = deps.users?.[String(m.chat.id)] ?? (await deps.userFor?.(String(m.chat.id)));
    if (!userId) {
      await send(m.chat.id, deps.onUnknown ? await deps.onUnknown(String(m.chat.id), m.text, ref) : "This chat is not set up for this agent.");
      return;
    }
    if (deps.intercept) {
      const r = await deps.intercept({ userId, text: m.text, ref });
      if (r.consumed) {
        await deleteMessage(ref);
        if (r.reply) await send(m.chat.id, r.reply);
        return;
      }
    }
    // The talking model's turn can take minutes (helpers, a slow model). It runs off the poll loop, one turn at a time
    // per user, so everyone else's messages, and this user's APPROVE, LOGIN and STOP replies, are still read at once.
    const text = m.text ?? "";
    const turn = (turns.get(userId) ?? Promise.resolve()).then(async () => {
      const reply = await deps.onMessage({ channel: "telegram", userId, text, receivedAt: new Date(m.date * 1000).toISOString(), ref });
      if (reply) await send(m.chat.id, reply);
    }).catch(async (e) => {
      console.error(`[telegram] turn for ${userId} failed: ${(e as Error).message}`);
      await send(m.chat.id, "Something went wrong on my side. Please send that again.").catch(() => {});
    });
    turns.set(userId, turn);
    void turn.finally(() => { if (turns.get(userId) === turn) turns.delete(userId); });
  }
  const turns = new Map<string, Promise<void>>();
  /** Resolves when every turn started so far has finished. For tests and a clean shutdown. */
  const idle = async () => { await Promise.all([...turns.values()]); };

  /** One poll. Returns how many updates it handled. The offset moves past an update before it is handled, so a crash drops at most that one and never repeats it. */
  async function pollOnce(): Promise<number> {
    const updates = (await api("getUpdates", { offset: readOffset() + 1, timeout: deps.pollSeconds ?? 25, allowed_updates: ["message"] })) as Update[];
    for (const u of updates) {
      writeOffset(u.update_id);
      try {
        await handle(u);
      } catch (e) {
        console.error(`[telegram] update ${u.update_id} failed: ${(e as Error).message}`);
      }
    }
    return updates.length;
  }

  async function run(signal?: AbortSignal) {
    while (!signal?.aborted) {
      try {
        await pollOnce();
      } catch (e) {
        console.error(`[telegram] poll failed: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  /** Sends a picture, such as a browser screenshot, to the user's chat. False when they have no chat. */
  const sendPhotoToUser = async (userId: string, image: Uint8Array, caption?: string): Promise<boolean> => {
    const known = Object.entries(deps.users ?? {}).find(([, u]) => u === userId)?.[0];
    const chatId = Number(known ?? (await deps.chatFor?.(userId)));
    if (!Number.isFinite(chatId)) return false;
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (caption) form.set("caption", caption.slice(0, 1000));
    const jpeg = image[0] === 0xff && image[1] === 0xd8;
    form.set("photo", new Blob([image as BlobPart], { type: jpeg ? "image/jpeg" : "image/png" }), jpeg ? "screenshot.jpg" : "screenshot.png");
    const res = await http(`https://api.telegram.org/bot${deps.token}/sendPhoto`, { method: "POST", body: form });
    return res.ok;
  };

  return { pollOnce, run, idle, sendToUser, sendPhotoToUser, sendToChat: send, deleteMessage };
}
