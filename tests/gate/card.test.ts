import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/contracts/fakes";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { fillCard, CARD_PLACEHOLDER, type PaymentsApi, type PaymentState } from "@/lib/agent/doer/card";
import { emptyMask } from "@/lib/trust/credentials";
import { makeIntent } from "@/lib/trust/intent";
import { fakePage } from "./fake-page";

let page: ReturnType<typeof fakePage>;
vi.mock("@/lib/notte", () => ({ notte: () => ({ sessions: page.sessions }), stopSession: async () => {} }));

const REAL = "5555444433331111"; // what Notte would type in the browser; it must never show up in our process
const intent = makeIntent({ runId: "r1", userId: "kai", payee: "BayRent", amountCents: 1000, currency: "USD", pageUrl: "http://x/pay", evidence: "Pay BayRent 10.00", instruction: "pay" });

function setup(approved: boolean, statuses: string[] = ["ready"]) {
  const store = new MemoryStore();
  const ctx: DoerCtx = { req: { runId: "r1", userId: "kai", instruction: "x", workspaceDir: "/nope", mode: "bench" }, sessionId: "s1", store, elements: new Map(), vault: { sites: {} }, mask: emptyMask() };
  if (approved) {
    ctx.intent = intent;
    ctx.approval = { intentId: intent.id } as DoerCtx["approval"];
    ctx.decision = { state: "approved", reasons: [] } as unknown as DoerCtx["decision"];
  }
  const sent: string[] = [];
  ctx.sendApprovalLink = async (u) => { sent.push(u); };
  const created: unknown[] = [];
  const queue = [...statuses];
  const st = (status: string): PaymentState => ({ id: "pay1", status, approval_url: "https://link.test/approve/abc" });
  const api: PaymentsApi = { create: async (_s, b) => { created.push(b); return st("awaiting_approval"); }, get: async () => st(queue.shift() ?? "ready") };
  const tools = buildDoerTools(ctx, async () => { throw new Error("no gate"); });
  return { ctx, store, api, sent, created, tools };
}
const FIELDS = { number: "#cc", cvv: "#sec" };

/** Notte swaps card placeholders inside the browser; the fake does the same for the test's own real value. */
const swapping = () => {
  const exec = page.sessions.execute.bind(page.sessions);
  page.sessions.execute = async (id, a) => exec(id, a.type === "fill" && Object.values(CARD_PLACEHOLDER).includes(a.value as never) ? { ...a, value: REAL } : a);
};
beforeEach(() => { page = fakePage({ checkout: true }); process.env.SHARED_WALLET_USER = "kai"; });
afterEach(() => { delete process.env.SHARED_WALLET_USER; });

describe("fill_card", () => {
  it("refuses before approval: nothing typed, no payment requested", async () => {
    const s = setup(false);
    const r = await (s.tools.fill_card.execute as (i: object, o: object) => Promise<unknown>)({ fields: FIELDS }, { toolCallId: "t", messages: [] });
    expect(r).toMatchObject({ card_filled: false });
    expect(page.field("cc")).toBe("");
    expect(page.field("sec")).toBe("");
    expect(s.created).toEqual([]);
  });

  it("after approval: asks Notte for exactly the approved payee and amount, sends the link only to the user, fills placeholders only", async () => {
    swapping();
    const s = setup(true, ["awaiting_approval", "ready"]);
    const r = await fillCard(s.ctx, FIELDS, { api: s.api, wait: async () => {} });
    expect(s.created).toEqual([expect.objectContaining({ amount: "10.00", currency: "usd", merchant_name: "BayRent", mode: "test" })]);
    expect(s.sent).toEqual(["https://link.test/approve/abc"]);
    expect(JSON.stringify(r)).not.toContain("link.test");
    expect(r).toEqual({ card_filled: true, filled: ["number", "cvv"] });
    expect(page.field("cc")).toBe(REAL);
  });

  it("fails closed when Notte did not swap the cvv placeholder (field still shows it)", async () => {
    const s = setup(true);
    const r = await fillCard(s.ctx, { cvv: "#sec" }, { api: s.api, wait: async () => {} });
    expect(r.card_filled).toBe(false);
    expect(page.field("sec")).toBe(CARD_PLACEHOLDER.cvv);
  });

  it("never types the card into a field that is not a card field", async () => {
    swapping();
    const s = setup(true);
    const r = await fillCard(s.ctx, { number: "#note" }, { api: s.api, wait: async () => {} });
    expect(r.card_filled).toBe(false);
    expect(page.field("note")).toBe("hello");
    const u = await fillCard(s.ctx, { number: "#u", cvv: "#p" }, { api: s.api, wait: async () => {} });
    expect(u.card_filled).toBe(false);
    expect(page.field("u")).toBe("");
  });

  it("no card digits in the tool output or any recorded step", async () => {
    swapping();
    const s = setup(true);
    s.ctx.cardPayment = { id: "pay1", status: "ready" };
    const r = await (s.tools.fill_card.execute as (i: object, o: object) => Promise<unknown>)({ fields: { number: "#u" } }, { toolCallId: "t", messages: [] });
    const all = JSON.stringify([r, s.store.steps]);
    expect(all).not.toContain(REAL);
    expect(all).not.toMatch(/\d{12,}/);
    expect(all).not.toContain("4242");
  });

  it("does not submit: the commit click stays blocked without a matching proposal", async () => {
    const s = setup(false);
    await page.sessions.execute("s1", { type: "fill", selector: "#go", value: "Submit payment" });
    await (s.tools.observe.execute as (i: object, o: object) => Promise<unknown>)({}, { toolCallId: "t", messages: [] });
    const r = await (s.tools.click.execute as unknown as (i: object, o: object) => Promise<{ blocked?: boolean }>)({ target: "#go" }, { toolCallId: "t", messages: [] });
    expect(page.state.submits).toBe(0);
    expect(r).toMatchObject({ blocked: true });
  });
});

describe("the card approval link never reaches the model", () => {
  it("with no way to send the link, the tool output has no approval URL (the model could open it and approve)", async () => {
    const s = setup(true, ["awaiting_approval"]);
    s.ctx.sendApprovalLink = undefined;
    const out = await fillCard(s.ctx, FIELDS, { api: s.api, wait: async () => {}, attempts: 2 });
    expect(JSON.stringify(out)).not.toContain("link.test");
  });
});

import { paymentDescription } from "@/lib/agent/doer/card";
describe("payment description", () => {
  it("is at least the 100 characters Notte requires, and names payee and amount", () => {
    const d = paymentDescription({ id: "i1", payee: "X", amountCents: 100, currency: "usd", pageUrl: "https://x.co" });
    expect(d.length).toBeGreaterThanOrEqual(100);
    expect(d).toContain("1.00 USD to X");
  });
});
