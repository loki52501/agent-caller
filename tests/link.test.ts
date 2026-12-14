import { describe, expect, it } from "vitest";
import { createLinks } from "../agent/link";

function setup(over: Partial<Parameters<typeof createLinks>[0]> = {}) {
  const sent: Array<[string, string]> = [];
  const saved: Array<[string, string, { username: string; password: string }]> = [];
  const deleted: unknown[] = [];
  const remembered: Array<[string, string]> = [];
  let t = 0;
  const links = createLinks({
    send: async (u, text) => (sent.push([u, text]), true),
    saveLogin: async (u, url, login) => void saved.push([u, url, login]),
    deleteMessage: async (ref) => void deleted.push(ref),
    wallet: { status: async () => ({ status: "not_connected" }), connect: async () => ({ status: "awaiting_connection", connection_url: "https://link.example/w", connection_phrase: "blue fox" }) },
    walletOwner: () => "demo",
    remember: async (_u, k, v) => void remembered.push([k, v]),
    now: () => t,
    code: () => "K7Q2",
    ...over,
  });
  return { links, sent, saved, deleted, remembered, tick: (ms: number) => (t += ms) };
}

describe("link a site", () => {
  it("sends a form in the chat, saves the reply in the vault and deletes it", async () => {
    const s = setup();
    const told = await s.links.linkSite("u1", "letterboxd.com");
    expect(s.sent[0][1]).toContain("LOGIN K7Q2");
    expect(s.sent[0][1]).not.toMatch(/https?:\/\//);
    expect(told).toContain("Telegram");
    expect(await s.links.intercept({ userId: "u1", text: "what is this" })).toEqual({ consumed: false });
    const r = await s.links.intercept({ userId: "u1", text: "LOGIN k7q2\nuser: kai@example.org\npass: hunter2 x", ref: { chatId: 1, messageId: 2 } });
    expect(r.consumed).toBe(true);
    expect(r.reply).not.toContain("hunter2");
    expect(s.saved).toEqual([["u1", "https://letterboxd.com/", { username: "kai@example.org", password: "hunter2 x" }]]);
    expect(s.deleted).toEqual([{ chatId: 1, messageId: 2 }]);
    expect(JSON.stringify(s.remembered)).not.toContain("hunter2");
    expect(await s.links.intercept({ userId: "u1", text: "LOGIN K7Q2\nuser: a\npass: b" })).toEqual({ consumed: false });
  });
  it("asks again for a malformed reply and stops after three", async () => {
    const s = setup();
    await s.links.linkSite("u1", "letterboxd.com");
    expect((await s.links.intercept({ userId: "u1", text: "LOGIN K7Q2 kai hunter2", ref: 1 })).reply).toContain("format");
    await s.links.intercept({ userId: "u1", text: "LOGIN" });
    expect((await s.links.intercept({ userId: "u1", text: "LOGIN x" })).reply).toContain("stopped");
    expect(s.saved).toEqual([]);
    expect(s.deleted).toEqual([1]);
  });
  it("leaves a LOGIN reply with another code to the chore login handler", async () => {
    const s = setup();
    await s.links.linkSite("u1", "letterboxd.com");
    expect(await s.links.intercept({ userId: "u1", text: "LOGIN ZZZZ\nuser: a\npass: b" })).toEqual({ consumed: false });
  });
  it("expires, and says so when there is no chat", async () => {
    const s = setup();
    await s.links.linkSite("u1", "letterboxd.com");
    s.tick(11 * 60_000);
    expect(await s.links.intercept({ userId: "u1", text: "LOGIN K7Q2\nuser: a\npass: b" })).toEqual({ consumed: false });
    const none = setup({ send: async () => false });
    expect(await none.links.linkSite("u1", "letterboxd.com")).toContain("nothing was sent");
    expect(await none.links.linkSite("u1", "http://x.com")).toContain("https");
  });
});

describe("link a card", () => {
  it("sends the wallet link to the wallet owner only", async () => {
    const s = setup();
    expect(await s.links.linkPayment("demo", "link")).not.toContain("link.example");
    expect(s.sent[0][1]).toContain("https://link.example/w");
    expect(await s.links.linkPayment("u2", "link")).toContain("Nothing was sent");
    expect(s.sent).toHaveLength(1);
  });
  it("sends nothing when the wallet is already linked", async () => {
    const s = setup({ wallet: { status: async () => ({ status: "connected" }), connect: async () => { throw new Error("no"); } } });
    expect(await s.links.linkPayment("demo", "link")).toContain("already linked");
    expect(s.sent).toEqual([]);
  });
});

describe("a login typed without the LOGIN line", () => {
  it("answers the open form", async () => {
    const s = setup();
    await s.links.linkSite("u1", "linkedin.com");
    const r = await s.links.intercept({ userId: "u1", text: "user: kai@example.org\npass: hunter2", ref: 7 });
    expect(r.reply).toContain("Saved");
    expect(s.saved[0][2]).toEqual({ username: "kai@example.org", password: "hunter2" });
    expect(s.deleted).toEqual([7]);
  });
  it("is deleted and kept from the model when no form is open", async () => {
    const s = setup();
    const r = await s.links.intercept({ userId: "u1", text: "user: kai@example.org\npass: hunter2", ref: 9 });
    expect(r.consumed).toBe(true);
    expect(r.reply).not.toContain("hunter2");
    expect(s.saved).toEqual([]);
    expect(s.deleted).toEqual([9]);
  });
});

import { parseCard } from "../agent/link";
describe("the card form", () => {
  const reply = "CARD K7Q2\nname: Kai Lindqvist\nnumber: 4242 4242 4242 4242\nexpiry: 12/30\ncvc: 123";
  function cardSetup() {
    const sent: string[] = [];
    const cards: unknown[] = [];
    const deleted: unknown[] = [];
    const remembered: string[] = [];
    const links = createLinks({
      send: async (_u, t) => (sent.push(t), true),
      saveLogin: async () => {},
      saveCard: async (_u, c) => void cards.push(c),
      deleteMessage: async (ref) => void deleted.push(ref),
      wallet: { status: async () => ({ status: "not_connected" }), connect: async () => ({ status: "awaiting_connection", connection_url: "https://link.example/w" }) },
      walletOwner: () => "demo",
      remember: async (_u, k, v) => void remembered.push(`${k}=${v}`),
      code: () => "K7Q2",
    });
    return { links, sent, cards, deleted, remembered };
  }
  it("reads a card and refuses a bad number without repeating it", () => {
    expect(parseCard(reply).card).toEqual({ holder: "Kai Lindqvist", number: "4242424242424242", expiry: "12/30", cvc: "123" });
    const bad = parseCard(reply.replace("4242 4242 4242 4242", "4242 4242 4242 4241"));
    expect(bad.card).toBeUndefined();
    expect(bad.problem).not.toMatch(/\d{4}/);
  });
  it("saves the reply in the vault, deletes it and never repeats the number", async () => {
    const s = cardSetup();
    const told = await s.links.linkPayment("u1");
    expect(s.sent[0]).toContain("CARD K7Q2");
    expect(told).toContain("card form");
    const r = await s.links.intercept({ userId: "u1", text: reply, ref: 5 });
    expect(r.consumed).toBe(true);
    expect(r.reply).toContain("ending 4242");
    expect(r.reply).not.toContain("4242424242424242");
    expect(s.cards).toHaveLength(1);
    expect(s.deleted).toEqual([5]);
    expect(s.remembered.join(" ")).not.toMatch(/\d{13,}/);
  });
  it("deletes a card sent with no form open and keeps nothing", async () => {
    const s = cardSetup();
    const r = await s.links.intercept({ userId: "u1", text: "my card number is 4242 4242 4242 4242 cvv 123", ref: 6 });
    expect(r.consumed).toBe(true);
    expect(s.cards).toEqual([]);
    expect(s.deleted).toEqual([6]);
  });
  it("sends the Notte link when asked for it", async () => {
    const s = cardSetup();
    expect(await s.links.linkPayment("demo", "link")).toContain("payment link");
    expect(s.sent[0]).toContain("https://link.example/w");
  });
});

describe("ordinary messages that mention a card", () => {
  it("are left for the agent to read", async () => {
    const links = createLinks({
      send: async () => true, saveLogin: async () => {}, saveCard: async () => {}, deleteMessage: async () => { throw new Error("must not delete"); },
      wallet: { status: async () => ({ status: "not_connected" }), connect: async () => ({ status: "x" }) }, walletOwner: () => "demo", remember: async () => {},
    });
    for (const text of ["Card form please", "card was declined, try again", "CARD", "add my card"]) expect(await links.intercept({ userId: "u1", text, ref: 1 })).toEqual({ consumed: false });
  });
});
