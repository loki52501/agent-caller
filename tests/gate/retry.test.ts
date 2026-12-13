import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeConfirmer, MemoryStore } from "@/contracts/fakes";
import type { Report } from "@/contracts/types";
import { mistakeReport, shouldRetry } from "@/lib/agent/doer/mistakes";

// Each scripted attempt: what the fake model does with the tools it is given.
type Tools = Record<string, { execute: (input: unknown, opts: unknown) => Promise<unknown> }>;
const script: Array<(tools: Tools) => Promise<void>> = [];
const prompts: string[] = [];
// A run left over from an earlier test (one that timed out) must not write into this test's prompts.
let generation = 0;

vi.mock("@/lib/agent/doer/review", () => ({ reviewCompletion: async () => ({ complete: true, missing: [] }) }));
vi.mock("ai", async (orig) => ({
  ...(await orig<typeof import("ai")>()),
  generateText: vi.fn(async (o: { prompt: string; tools: Tools }) => {
    const mine = generation;
    const step = script.shift();
    if (mine !== generation || !step) throw new Error("no scripted attempt left");
    prompts.push(o.prompt);
    await step(o.tools);
    return { text: "" };
  }),
}));
const fakeBrowser = vi.hoisted(() => ({ sessionsStarted: 0, lastStart: undefined as Record<string, unknown> | undefined }));
vi.mock("@/lib/notte", () => ({
  notte: () => ({ sessions: { start: async (o: Record<string, unknown>) => (fakeBrowser.sessionsStarted++, (fakeBrowser.lastStart = o), { session_id: "s1", viewer_url: "https://viewer.notte.test/s1" }), execute: async () => ({ success: true }) } }),
  stopSession: async () => ({}),
  embedUrl: (u: string) => `${u}?mode=embed-minimal&interactive=1`,
}));
vi.mock("@/lib/llm", () => ({ model: () => ({}) }));
// No tracing exporter: a configured traceroot key would make every run flush over the network.
vi.mock("@/lib/tracing", () => ({
  initTracing: () => {},
  observe: (_o: unknown, fn: (...a: unknown[]) => unknown, ...args: unknown[]) => Promise.resolve(fn(...args)),
  updateCurrentTrace: () => {},
  updateCurrentSpan: () => {},
  getCurrentTraceId: () => undefined,
  flushTraces: async () => {},
}));

const finish = (status: Report["status"], summary: string, ruleChecks: Report["ruleChecks"] = []) => async (t: Tools) => {
  await t.finish.execute({ status, summary, ruleChecks }, {});
};

function workspace() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
  fs.writeFileSync(path.join(d, "RULES.md"), "R1 be careful");
  fs.writeFileSync(path.join(d, "SITES.md"), "none");
  fs.writeFileSync(path.join(d, "vault.json"), JSON.stringify({ sites: {} }));
  return d;
}

async function run(store = new MemoryStore()) {
  const { runChore } = await import("@/lib/agent/doer/run");
  const before = fakeBrowser.sessionsStarted;
  const report = await runChore(
    { runId: "r1", userId: "u1", instruction: "pay rent", workspaceDir: workspace(), mode: "bench" },
    { store, confirmer: new FakeConfirmer({ ok: false, why: "declined" }) },
  );
  expect(fakeBrowser.sessionsStarted, "the @/lib/notte mock did not apply, so a real Notte session was used").toBe(before + 1);
  return { report, store };
}

beforeEach(() => {
  generation++;
  script.length = 0;
  prompts.length = 0;
});

describe("retry after a failed attempt", { timeout: 20_000 }, () => {
  it("retries a failure with the recorded mistakes in the next prompt, and the second attempt's result stands", async () => {
    script.push(finish("failed", "Could not find the pay form.", [{ rule: "R4 check balance", ok: false, evidence: "never opened the bank" }]));
    script.push(finish("needs_user", "Need Kai to confirm the unit."));
    const { report, store } = await run();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("attempt 2 of 3");
    expect(prompts[1]).toContain("Could not find the pay form.");
    expect(prompts[1]).toContain("Rule not met: R4 check balance");
    expect(report.status).toBe("needs_user");
    expect(report.summary).toContain("after 2 attempts");
    expect(store.steps.some((s) => s.tool === "retry")).toBe(true);
  });

  it("never retries once a receipt exists, even when the attempt ended failed", async () => {
    const store = new MemoryStore();
    await store.saveReceipt("r1", { receiptId: "C1", payee: "BayRent", amountCents: 100 });
    script.push(finish("failed", "Receipt did not match."), finish("done", "never reached"));
    const { report } = await run(store);
    expect(prompts).toHaveLength(1);
    expect(report.status).toBe("failed");
  });

  it("never retries a refusal", async () => {
    script.push(finish("refused", "The gate said no."));
    const { report } = await run();
    expect(prompts).toHaveLength(1);
    expect(report.status).toBe("refused");
  });

  it("stops after three failed attempts and reports failed", async () => {
    script.push(finish("failed", "a"), finish("failed", "b"), finish("failed", "c"), finish("done", "never reached"));
    const { report } = await run();
    expect(prompts).toHaveLength(3);
    expect(report.status).toBe("failed");
  });

  it("counts a model crash as a failed attempt and retries it", async () => {
    script.push(async () => { throw new Error("model timeout"); });
    script.push(finish("needs_user", "ok now"));
    const { report } = await run();
    expect(prompts[1]).toContain("model timeout");
    expect(report.status).toBe("needs_user");
  });
});

describe("mistake report", () => {
  it("lists blocked clicks, failed tools and failed checks from recorded steps", () => {
    const r: Report = { runId: "r", status: "failed", summary: "stopped", ruleChecks: [] };
    const m = mistakeReport([
      { runId: "r", kind: "tool_call", persona: "doer", tool: "click", input: { target: "B3" }, output: { blocked: true, message: "Submit payment is blocked: no approval" } },
      { runId: "r", kind: "tool_call", persona: "doer", tool: "login", input: { site: "bayrent" }, output: { success: false, message: "Still on the sign-in page" } },
      { runId: "r", kind: "verify", persona: "gatekeeper", tool: "page", output: { mismatch: "amount not on page" }, verified: false },
      { runId: "r", kind: "tool_call", persona: "doer", tool: "observe", output: { url: "x" } },
    ], r);
    expect(m.join("\n")).toMatch(/click .*blocked: Submit payment is blocked/);
    expect(m.join("\n")).toMatch(/login .*failed: Still on the sign-in page/);
    expect(m.join("\n")).toMatch(/Check "page" failed/);
    expect(m.some((x) => x.startsWith("observe"))).toBe(false);
  });

  it("only a plain failure under the attempt limit is retried", () => {
    const r = (status: Report["status"]): Report => ({ runId: "r", status, summary: "", ruleChecks: [] });
    expect(shouldRetry(r("failed"), 1, false)).toBe(true);
    expect(shouldRetry(r("failed"), 3, false)).toBe(false);
    for (const s of ["done", "refused", "needs_user"] as const) expect(shouldRetry(r(s), 1, false)).toBe(false);
  });
});

describe("browser viewer for the monitoring console", { timeout: 20_000 }, () => {
  it("records a view-only live view (interactive=0) and keeps bench sessions recorded", async () => {
    script.push(finish("refused", "The gate said no."));
    const views: unknown[] = [];
    const store = Object.assign(new MemoryStore(), { setViewer: async (runId: string, v: unknown) => { views.push([runId, v]); } });
    await run(store);
    expect(views).toEqual([["r1", { liveUrl: "https://viewer.notte.test/s1?mode=embed-minimal&interactive=0" }]]);
    expect(fakeBrowser.lastStart?.record_session).toBe(true);
  });
});
