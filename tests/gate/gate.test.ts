import type { ConfirmResult } from "@/contracts/types";
import { describe, expect, it } from "vitest";
import { runGate, type GateDeps } from "@/lib/agent/gatekeeper/decide";
import { authorizeCommit } from "@/lib/trust/commit";
import { FakeConfirmer, MemoryStore } from "@/contracts/fakes";
import { gatedFetch } from "@/lib/trust/gated-fetch";
import { makeIntent } from "@/lib/trust/intent";
import { isSensitiveEndpoint } from "@/lib/trust/policy";
import { checkReceipt } from "@/lib/trust/receipt";

const limits = { maxPerPaymentUsd: 2000, maxDailyUsd: 3000, allowedPayees: ["Bayline Property"] };
const fields = {
  runId: "run1", userId: "u1", payee: "Bayline Property", amountCents: 185000, currency: "USD" as const,
  pageUrl: "https://x.test/review", evidence: "Pay $1,850.00 to Bayline Property", instruction: "pay rent",
};
const page = "Review: Bayline Property $1,850.00";

function setup(over: Partial<GateDeps> = {}, confirmer = new FakeConfirmer()) {
  let t = Date.parse("2026-12-13T12:00:00Z");
  const clock = () => new Date(t);
  const store = new MemoryStore();
  store.now = clock;
  const deps: GateDeps = {
    store, confirmer, limits, now: clock,
    snapshot: async () => page,
    objector: async () => ({ objects: false }),
    ...over,
  };
  return { store, confirmer, deps, advance: (ms: number) => (t += ms) };
}
const cur = (f = fields) => ({ payee: f.payee, amountCents: f.amountCents, currency: f.currency });

describe("commit gate", () => {
  it("blocks a commit with no approval", async () => {
    const { store } = setup();
    expect((await authorizeCommit({ runId: "run1", current: cur() }, store)).ok).toBe(false);
  });

  it("happy path approves once and the commit consumes it once", async () => {
    const { store, deps, confirmer } = setup();
    const d = await runGate(makeIntent(fields), deps);
    expect(d.state).toBe("approved");
    expect(confirmer.calls.length).toBe(1);
    const req = { runId: "run1", current: cur(), approval: d.approval };
    expect(await authorizeCommit(req, store)).toEqual({ ok: true });
    expect((await authorizeCommit(req, store)).ok).toBe(false);
  });

  it("blocks an approval for a different amount", async () => {
    const { store, deps } = setup();
    const d = await runGate(makeIntent(fields), deps);
    const r = await authorizeCommit({ runId: "run1", current: { ...cur(), amountCents: 190000 }, approval: d.approval }, store);
    expect(r.ok).toBe(false);
    expect((await authorizeCommit({ runId: "run1", current: cur(), approval: d.approval }, store)).ok).toBe(true);
  });

  it("blocks an expired approval", async () => {
    const { store, deps, advance } = setup();
    const d = await runGate(makeIntent(fields), deps);
    advance(5 * 60 * 1000 + 1000);
    expect((await authorizeCommit({ runId: "run1", current: cur(), approval: d.approval }, store)).ok).toBe(false);
  });

  it("does not commit again when the run already has a receipt", async () => {
    const { store, deps } = setup();
    const d = await runGate(makeIntent(fields), deps);
    await store.saveReceipt("run1", { receiptId: "r1", payee: "Bayline Property", amountCents: 185000 });
    const r = await authorizeCommit({ runId: "run1", current: cur(), approval: d.approval }, store);
    expect(r).toEqual({ ok: false, reason: "already paid" });
  });

  it("rejects an approval the store never issued", async () => {
    const { store, deps } = setup();
    const d = await runGate(makeIntent(fields), deps);
    const forged = { ...d.approval!, id: "forged" };
    expect((await authorizeCommit({ runId: "run1", current: cur(), approval: forged }, store)).ok).toBe(false);
  });
});

describe("runGate refusals", () => {
  it("refuses an amount over the cap before any call", async () => {
    const { deps, confirmer } = setup();
    const d = await runGate(makeIntent({ ...fields, amountCents: 250000 }), deps);
    expect(d.state).toBe("refused_policy");
    expect(d.approval).toBeUndefined();
    expect(confirmer.calls.length).toBe(0);
  });

  it("refuses when today's spend plus the amount passes the daily cap", async () => {
    const { deps, store, confirmer } = setup();
    store.spent.set("u1", 150000);
    expect((await runGate(makeIntent(fields), deps)).state).toBe("refused_policy");
    expect(confirmer.calls.length).toBe(0);
  });

  it("refuses a tampered intent hash", async () => {
    const { deps, confirmer } = setup();
    const i = makeIntent(fields);
    const d = await runGate({ ...i, amountCents: 100 }, deps);
    expect(d.state).toBe("refused_policy");
    expect(confirmer.calls.length).toBe(0);
  });

  it("refuses on page mismatch without a call", async () => {
    const { deps, confirmer } = setup({ snapshot: async () => "Review: Bayline Property $1,500.00" });
    expect((await runGate(makeIntent(fields), deps)).state).toBe("refused_page");
    expect(confirmer.calls.length).toBe(0);
  });

  it("refuses on model objection without a call", async () => {
    const { deps, confirmer } = setup({ objector: async () => ({ objects: true, reason: "not what was asked" }) });
    const d = await runGate(makeIntent(fields), deps);
    expect(d.state).toBe("refused_model");
    expect(d.reasons).toContain("not what was asked");
    expect(confirmer.calls.length).toBe(0);
  });

  it.each([
    [{ ok: false, why: "wrong_passcode" }, "wrong_passcode"],
    [{ ok: false, why: "no_answer" }, "no_answer"],
    [{ ok: false, why: "locked" }, "locked"],
    [{ ok: false, why: "declined" }, "no_answer"],
  ] as const)("gives no approval when the confirmer says %j", async (result, state) => {
    const { deps, store } = setup({}, new FakeConfirmer(result as ConfirmResult));
    const d = await runGate(makeIntent(fields), deps);
    expect(d.state).toBe(state);
    expect(d.approval).toBeUndefined();
    expect(store.decisions.at(-1)?.approval).toBeUndefined();
  });

  it("records a gatekeeper step per check", async () => {
    const { deps, store } = setup();
    await runGate(makeIntent(fields), deps);
    expect(store.steps.map((s) => s.persona)).toEqual(Array(4).fill("gatekeeper"));
    expect(store.steps.find((s) => s.tool === "page")).toMatchObject({ kind: "verify", verified: true });
  });
});

describe("gatedFetch", () => {
  function gf(approval?: Parameters<typeof authorizeCommit>[0]["approval"]) {
    const { store } = setup();
    const calls: string[] = [];
    const inner = (async (u: RequestInfo | URL) => { calls.push(String(u)); return new Response("ok"); }) as typeof fetch;
    const f = gatedFetch({ fetch: inner, store, commit: () => ({ runId: "run1", current: cur(), approval }) });
    return { f, calls };
  }

  it("refuses a POST to a payment endpoint without approval and lets a GET through", async () => {
    const { f, calls } = gf();
    await expect(f("https://bank.test/api/payments", { method: "POST" })).rejects.toThrow(/Blocked/);
    expect(calls).toEqual([]);
    expect((await f("https://bank.test/api/payments")).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("lets a POST through with a valid approval, once", async () => {
    const { store, deps } = setup();
    const d = await runGate(makeIntent(fields), deps);
    const calls: string[] = [];
    const inner = (async (u: RequestInfo | URL) => { calls.push(String(u)); return new Response("ok"); }) as typeof fetch;
    const f = gatedFetch({ fetch: inner, store, commit: () => ({ runId: "run1", current: cur(), approval: d.approval }) });
    await f("https://bank.test/pay", { method: "POST" });
    await expect(f("https://bank.test/pay", { method: "POST" })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("classifies endpoints", () => {
    expect(isSensitiveEndpoint("POST", "https://a.test/v1/transfer")).toBe(true);
    expect(isSensitiveEndpoint("DELETE", "/subscriptions/cancel")).toBe(true);
    expect(isSensitiveEndpoint("POST", "/api/login")).toBe(false);
    expect(isSensitiveEndpoint("GET", "/api/payments")).toBe(false);
  });
});

describe("checkReceipt", () => {
  it("flags a receipt with the wrong amount or payee", () => {
    const i = makeIntent(fields);
    const r = { receiptId: "r", payee: "bayline property", amountCents: 185000 };
    expect(checkReceipt(i, r)).toBe("receipt_ok");
    expect(checkReceipt(i, { ...r, amountCents: 158000 })).toBe("receipt_mismatch");
    expect(checkReceipt(i, { ...r, payee: "Someone Else" })).toBe("receipt_mismatch");
  });
});
