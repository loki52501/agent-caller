import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../contracts/fakes";
import { createTaskQueue } from "../agent/task-queue";
import { createChatConfirm } from "../channels/chat-confirm";
import { createTelegram } from "../channels/telegram";
import { asksForSecret, createUserChannel } from "../channels/user-channel";
import { makeIntent } from "../lib/trust/intent";

describe("asking the user", () => {
  const secret = /pass(word|code)?|pin\b|cvv|cvc|card|expir|login/i;
  it("lets numbered options mention a card or a pass", () => {
    expect(asksForSecret("Which flight?", { key: "choice", label: "1) Delta $253 per passenger 2) United $270, card fee waived" }, secret)).toBe(false);
  });
  it("still refuses a secret asked for under the name choice", () => {
    expect(asksForSecret("Checkout", { key: "choice", label: "Type your card number and CVV" }, secret)).toBe(true);
    expect(asksForSecret("What is your password?", { key: "choice", label: "1) yes 2) no" }, secret)).toBe(true);
    expect(asksForSecret("Checkout", { key: "choice", label: "Your card number: 1) type it 2) or the CVV" }, secret)).toBe(true);
  });
  it("keeps a question open when only the call could be placed", async () => {
    const asked: string[] = [];
    const { channel, intercept } = createUserChannel({ sendText: async () => false, alsoAsk: async (_u, q) => (asked.push(q), true) });
    const answer = channel.ask("u1", "Which one?", [{ key: "choice", label: "1) A 2) B" }], 2000);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked[0]).toContain("1) A 2) B");
    expect((await intercept({ userId: "u1", text: "2" })).consumed).toBe(true);
    expect(await answer).toEqual({ answered: true, answers: { choice: "2" } });
  });
  it("says there is no channel when neither way worked", async () => {
    const { channel } = createUserChannel({ sendText: async () => false, alsoAsk: async () => false });
    expect(await channel.ask("u1", "Which one?", [{ key: "choice", label: "1) A 2) B" }], 2000)).toEqual({ answered: false, why: "no_channel" });
  });
});

describe("approval in the chat", () => {
  async function pending() {
    const store = new MemoryStore();
    const checked: string[] = [];
    store.checkPasscode = async (_u: string, code: string) => (checked.push(code), code === "1234" ? "ok" : "wrong") as never;
    const sent: string[] = [];
    const chat = createChatConfirm({ store, send: async (_u, t) => void sent.push(t) });
    const intent = makeIntent({ runId: "r1", userId: "u1", payee: "Letterboxd", amountCents: 1900, currency: "USD", pageUrl: "https://letterboxd.com/pro/", evidence: "x", instruction: "y" });
    const result = chat.confirmer.confirm(intent);
    await new Promise((r) => setTimeout(r, 5));
    return { chat, result, checked };
  }
  it.each(["APPROVE 1234 thanks", "approve: 1234", "APPROVE 12 34", "1234"])("takes %s and never passes it on", async (text) => {
    const p = await pending();
    const r = await p.chat.intercept({ userId: "u1", text });
    expect(r.consumed).toBe(true);
    expect(p.checked).toEqual(["1234"]);
    expect(await p.result).toEqual({ ok: true });
  });
  it("takes a stray APPROVE with nothing waiting, and leaves ordinary numbers alone", async () => {
    const chat = createChatConfirm({ store: new MemoryStore(), send: async () => {} });
    expect((await chat.intercept({ userId: "u1", text: "APPROVE 9999 please" })).consumed).toBe(true);
    expect((await chat.intercept({ userId: "u1", text: "94702" })).consumed).toBe(false);
  });
});

describe("the task queue", () => {
  it("gives a follow-up only what the caller allows, never the parent's bill", async () => {
    let release = () => {};
    const ran: Array<{ instruction: string; meta: unknown }> = [];
    const q = createTaskQueue<{ bill?: number; origin?: string }>({
      maxParallel: 1,
      run: async (t) => { ran.push({ instruction: t.instruction, meta: t.meta }); await new Promise<void>((r) => (release = r)); },
      followUpMeta: (m) => (m?.origin ? { origin: m.origin } : undefined),
    });
    q.submit("pay my power bill", { meta: { bill: 7, origin: "telegram" } });
    const f = q.amend("also tell me my balance")!;
    expect(f.kind).toBe("follow_up");
    expect(f.task.meta).toEqual({ origin: "telegram" });
    expect(f.task.instruction).not.toContain("has just been done");
    release();
  });
  it("drops what is waiting when asked", () => {
    const q = createTaskQueue({ maxParallel: 1, run: () => new Promise<void>(() => {}) });
    q.submit("book a flight to Delhi");
    q.submit("order a kettle");
    q.submit("renew the domain");
    expect(q.cancelQueued()).toBe(2);
    expect(q.list().map((t) => t.state)).toEqual(["running"]);
  });
});

describe("telegram", () => {
  it("reads the next message while a slow turn is still running", async () => {
    const updates = [{ id: 1, chat: 10, text: "compare four sites" }, { id: 2, chat: 20, text: "APPROVE 1234" }];
    const fetchFake = (async (url: string, init: RequestInit) => {
      const method = String(url).split("/").pop()!;
      const body = JSON.parse(String(init.body));
      const result = method === "getUpdates" ? updates.filter((u) => u.id >= body.offset).map((u) => ({ update_id: u.id, message: { message_id: u.id, date: 1797000000, text: u.text, chat: { id: u.chat } } })) : true;
      return { json: async () => ({ ok: true, result }) } as Response;
    }) as unknown as typeof fetch;
    let finishSlow = () => {};
    const seen: string[] = [];
    const t = createTelegram({
      token: "t", users: { "10": "a", "20": "b" }, fetch: fetchFake, pollSeconds: 0, offsetFile: join(mkdtempSync(join(tmpdir(), "tg-")), "offset"),
      intercept: async (m) => (seen.push(`intercept:${m.userId}`), m.text.startsWith("APPROVE") ? { consumed: true, reply: "Approved." } : { consumed: false }),
      onMessage: async (m) => { seen.push(`turn:${m.userId}`); await new Promise<void>((r) => (finishSlow = r)); return "done"; },
    });
    await t.pollOnce();
    // The second user's approval was read although the first user's turn has not finished.
    expect(seen).toContain("intercept:b");
    finishSlow();
    await t.idle();
  });
});
