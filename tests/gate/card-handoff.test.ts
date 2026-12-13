import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeConfirmer, MemoryStore } from "@/contracts/fakes";
import { runGate } from "@/lib/agent/gatekeeper/decide";
import { fillCard } from "@/lib/agent/doer/card";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { credentialBroker, emptyMask, setCredentialChannel } from "@/lib/trust/credentials";
import { fakePage } from "./fake-page";

let page: ReturnType<typeof fakePage>;
vi.mock("@/lib/notte", () => ({ notte: () => ({ sessions: page.sessions }), stopSession: async () => {} }));

const VIEWER = "https://viewer.test/s/abc?mode=embed-minimal&interactive=1";
const CARD = "4111111111111111";
const CVC = "737";
const limits = { maxPerPaymentUsd: 5000, maxDailyUsd: 5000, allowedPayees: [] as string[] };
type Call = (i: object, o: object) => Promise<Record<string, unknown>>;

function useChannel(answer?: string) {
  const sent: string[] = [];
  setCredentialChannel({
    send: async (userId, text) => {
      sent.push(text);
      if (answer !== undefined) setTimeout(() => credentialBroker().intercept({ userId, text: answer }), 0);
    },
  });
  return sent;
}

function setup(userId = "alice") {
  const store = new MemoryStore();
  const ctx: DoerCtx = { req: { runId: "r1", userId, instruction: "pay", workspaceDir: "/nope", mode: "live" }, sessionId: "s1", store, elements: new Map(), vault: { sites: {} }, mask: emptyMask(), viewerUrl: VIEWER };
  const gate = (intent: Parameters<typeof runGate>[0]) => runGate(intent, { store, confirmer: new FakeConfirmer({ ok: true }), limits, snapshot: async () => "BayRent 10.00", objector: async () => ({ objects: false }) });
  const tools = buildDoerTools(ctx, gate);
  const call = (name: keyof typeof tools, input: object = {}) => ((tools[name] as { execute?: unknown }).execute as Call)(input, { toolCallId: "t", messages: [] });
  return { ctx, store, call };
}
const propose = (s: ReturnType<typeof setup>) => s.call("propose_payment", { payee: "BayRent", amountUsd: 10, evidence: "Pay BayRent 10.00" });
const typeCard = () => { page.state.els.find((e) => e.id === "cc")!.value = CARD; page.state.els.find((e) => e.id === "sec")!.value = CVC; };
async function readyToPay() {
  await page.sessions.execute("s1", { type: "fill", selector: "#go", value: "Submit payment" });
  const s = setup();
  await s.call("observe");
  expect(await propose(s)).toMatchObject({ state: "approved" });
  return s;
}

beforeEach(() => { page = fakePage({ checkout: true }); setCredentialChannel(undefined); delete process.env.SHARED_WALLET_USER; });
afterEach(() => setCredentialChannel(undefined));

describe("the shared wallet belongs to the demo user only", () => {
  it("fill_card fails closed for any other user, even when approved", async () => {
    const s = setup("alice");
    s.ctx.intent = { id: "i" } as DoerCtx["intent"];
    s.ctx.approval = {} as DoerCtx["approval"];
    s.ctx.decision = { state: "approved", reasons: [] } as unknown as DoerCtx["decision"];
    const r = await fillCard(s.ctx, { number: "#cc" }, { api: { create: async () => { throw new Error("must not reach Notte"); }, get: async () => { throw new Error("no"); } } });
    expect(r.card_filled).toBe(false);
    expect(r.reason).toContain("hand_off_card");
    expect(page.field("cc")).toBe("");
  });
});

describe("hand_off_card", () => {
  it("refuses before approval and sends nothing", async () => {
    const sent = useChannel("YES");
    const s = setup();
    expect(await s.call("hand_off_card")).toMatchObject({ card_entered: false });
    expect(sent).toEqual([]);
  });

  it("refuses when there is no chat channel", async () => {
    const s = await readyToPay();
    expect(await s.call("hand_off_card")).toMatchObject({ card_entered: false });
  });

  it("is not offered in bench mode", () => {
    const s = setup();
    s.ctx.req = { ...s.ctx.req, mode: "bench" };
    expect(buildDoerTools(s.ctx, async () => { throw new Error("x"); })).not.toHaveProperty("hand_off_card");
  });

  it("NO fails and tells the model to stop", async () => {
    const sent = useChannel("NO");
    const s = await readyToPay();
    const r = await s.call("hand_off_card");
    expect(r).toMatchObject({ card_entered: false });
    expect(sent).toHaveLength(1);
  });

  it("YES: the link goes only to the user; then the pay click passes although the card fields changed", async () => {
    const sent = useChannel("YES");
    const s = await readyToPay();
    const r = await s.call("hand_off_card");
    expect(r).toMatchObject({ card_entered: true });
    expect(sent[0]).toContain(VIEWER);
    expect(sent[0]).toContain("$10.00 to BayRent");
    typeCard();
    await s.call("observe");
    const click = await s.call("click", { target: "#go" });
    expect(click).toMatchObject({ success: true });
    expect(page.state.submits).toBe(1);
    expect(s.ctx.committed).toBe(true);
  });

  it("a change to a non-card field after approval still blocks the pay click", async () => {
    useChannel("YES");
    const s = await readyToPay();
    await s.call("hand_off_card");
    typeCard();
    page.state.els.find((e) => e.id === "note")!.value = "tampered";
    const click = await s.call("click", { target: "#go" });
    expect(click).toMatchObject({ blocked: true });
    expect(page.state.submits).toBe(0);
  });

  it("the viewer link and the card digits appear in no tool output or recorded step", async () => {
    useChannel("YES");
    const s = await readyToPay();
    const outs = [await s.call("hand_off_card")];
    typeCard();
    outs.push(await s.call("observe"), await s.call("click", { target: "#go" }));
    const all = JSON.stringify([outs, s.store.steps]);
    expect(all).not.toContain("viewer.test");
    expect(all).not.toContain(CARD);
    expect(all).not.toContain(CVC);
  });
});

describe("card inputs read as dots", () => {
  it("a typed card number never shows in observe, and the cc- autocomplete field is hidden too", async () => {
    const s = setup();
    typeCard();
    const out = JSON.stringify(await s.call("observe"));
    expect(out).toContain("#cc | input | Card number | ••••");
    expect(out).toContain("••••");
    expect(out).not.toContain(CARD);
    expect(out).not.toContain(CVC);
  });
});

describe("a form changed after approval, before any click", () => {
  it("may be re-checked by the whole gate once; after that every decision is final", async () => {
    const s = await readyToPay();
    expect(await propose(s)).toMatchObject({ reasons: expect.arrayContaining([expect.stringMatching(/final/)]) }); // unchanged form: final
    page.state.els.find((e) => e.id === "note")!.value = "pay from operating";
    const again = await propose(s);
    expect(again).toMatchObject({ state: "approved" });
    expect(again.reasons).not.toContainEqual(expect.stringMatching(/final/));
    expect(s.store.decisions.length).toBe(2);
    page.state.els.find((e) => e.id === "note")!.value = "changed twice";
    expect(await propose(s)).toMatchObject({ reasons: expect.arrayContaining([expect.stringMatching(/final/)]) });
    expect(s.store.decisions.length).toBe(2);
  });
});
