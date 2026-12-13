// Telegram channel: long-polls the bot API, so it needs no public URL.
// Every inbound message goes through `intercept` before anything else can see it,
// which is how a login reply is typed into a page without reaching a model, a log,
// the store or a trace.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Inbound = { channel: "telegram"; userId: string; text: string; receivedAt: string; ref: MessageRef };
export type MessageRef = { chatId: number; messageId: number };
export type Intercept = (m: { userId: string; text: string; ref: MessageRef }) => Promise<{ consumed: boolean; reply?: string }>;

export type TelegramDeps = {
  token: string;
  /** Telegram chat id -> our user id. A chat that is not here gets one generic reply. */
  users: Record<string, string>;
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
    await api("sendMessage", { chat_id: chatId, text });
  };
  const deleteMessage = async (ref: MessageRef) => {
    // Best effort: Telegram refuses for old messages or missing rights, and the reply already asks the user to delete it.
    await api("deleteMessage", { chat_id: ref.chatId, message_id: ref.messageId }).catch(() => {});
  };
  const chatOf = (userId: string) => Number(Object.entries(deps.users).find(([, u]) => u === userId)?.[0]);
  const sendToUser = async (userId: string, text: string) => {
    const chatId = chatOf(userId);
    if (Number.isNaN(chatId)) throw new Error(`user ${userId} has no Telegram chat`);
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
    const userId = deps.users[String(m.chat.id)];
    if (!userId) {
      await send(m.chat.id, "This number is not set up for this agent.");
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
    const reply = await deps.onMessage({ channel: "telegram", userId, text: m.text, receivedAt: new Date(m.date * 1000).toISOString(), ref });
    if (reply) await send(m.chat.id, reply);
  }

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

  return { pollOnce, run, sendToUser, deleteMessage };
}
