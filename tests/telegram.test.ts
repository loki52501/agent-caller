import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTelegram, type Inbound } from "../channels/telegram";

type Call = { method: string; body: Record<string, unknown> };

/** A fake bot API: serves queued updates newer than the asked offset and records every call. */
function fakeTelegram(updates: Array<{ id: number; chat: number; text: string }>) {
  const calls: Call[] = [];
  const fetchFake = (async (url: string, init: RequestInit) => {
    const method = String(url).split("/").pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    const result =
      method === "getUpdates"
        ? updates
            .filter((u) => u.id >= body.offset)
            .map((u) => ({ update_id: u.id, message: { message_id: u.id * 10, date: 1797000000, text: u.text, chat: { id: u.chat } } }))
        : true;
    return { json: async () => ({ ok: true, result }) } as Response;
  }) as unknown as typeof fetch;
  return { calls, fetchFake };
}

function setup(updates: Array<{ id: number; chat: number; text: string }>, offsetFile = join(mkdtempSync(join(tmpdir(), "tg-")), "offset")) {
  const api = fakeTelegram(updates);
  const seen: Inbound[] = [];
  const intercepted: string[] = [];
  const bot = createTelegram({
    token: "T",
    users: { "100": "demo" },
    offsetFile,
    fetch: api.fetchFake,
    intercept: async ({ text }) => {
      if (!/^LOGIN\b/.test(text)) return { consumed: false };
      intercepted.push(text);
      return { consumed: true, reply: "Filled." };
    },
    onMessage: async (m) => {
      seen.push(m);
      return `On it: ${m.text}`;
    },
  });
  const sent = () => api.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
  const deleted = () => api.calls.filter((c) => c.method === "deleteMessage").map((c) => c.body.message_id);
  return { bot, seen, intercepted, sent, deleted, offsetFile, updates };
}

describe("telegram channel", () => {
  it("passes a known user's message on and sends the reply back", async () => {
    const t = setup([{ id: 1, chat: 100, text: "pay my rent" }]);
    await t.bot.pollOnce();
    expect(t.seen.map((m) => [m.userId, m.text])).toEqual([["demo", "pay my rent"]]);
    expect(t.sent()).toEqual(["On it: pay my rent"]);
  });

  it("gives an unknown chat one generic reply and nothing else", async () => {
    const t = setup([{ id: 1, chat: 999, text: "pay my rent" }]);
    await t.bot.pollOnce();
    expect(t.seen).toEqual([]);
    expect(t.sent()).toEqual(["This chat is not set up for this agent."]);
  });

  it("stops a login reply before the message handler and deletes it", async () => {
    const t = setup([{ id: 1, chat: 100, text: "LOGIN K7Q2\nuser: kai\npass: hunter2" }]);
    await t.bot.pollOnce();
    expect(t.seen).toEqual([]);
    expect(t.intercepted).toHaveLength(1);
    expect(t.deleted()).toEqual([10]);
    expect(t.sent()).toEqual(["Filled."]);
  });

  it("does not handle a message again after a restart", async () => {
    const first = setup([{ id: 1, chat: 100, text: "pay my rent" }]);
    await first.bot.pollOnce();
    const second = setup([...first.updates, { id: 2, chat: 100, text: "status" }], first.offsetFile);
    await second.bot.pollOnce();
    expect(second.seen.map((m) => m.text)).toEqual(["status"]);
  });
});

import { toTelegramHtml } from "../channels/telegram";
describe("telegram formatting", () => {
  it("turns loose markdown into Telegram's HTML and escapes the rest", () => {
    expect(toTelegramHtml("## Movies\n- **Dune** at 7 <tonight>\n* [AMC](https://amc.example/a?b=1&c=2)\n\n\n\nUse `LOGIN 1234`")).toBe(
      '<b>Movies</b>\n• <b>Dune</b> at 7 &lt;tonight&gt;\n• <a href="https://amc.example/a?b=1&amp;c=2">AMC</a>\n\nUse <code>LOGIN 1234</code>',
    );
  });
  it("leaves plain text and stray stars alone", () => {
    expect(toTelegramHtml("Paid $42.50 to Bay Power & Light. 2 * 3 = 6")).toBe("Paid $42.50 to Bay Power &amp; Light. 2 * 3 = 6");
  });
});
