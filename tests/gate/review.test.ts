import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/contracts/fakes";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { emptyMask } from "@/lib/trust/credentials";

vi.mock("@/lib/notte", () => ({ notte: () => ({ sessions: {} }), stopSession: async () => {} }));

function setup(review: DoerCtx["review"]) {
  const ctx: DoerCtx = { req: { runId: "r1", userId: "kai", instruction: "x", workspaceDir: "/nope", mode: "bench" }, sessionId: "s1", store: new MemoryStore(), elements: new Map(), vault: { sites: {} }, mask: emptyMask(), review };
  const tools = buildDoerTools(ctx, async () => { throw new Error("no gate"); });
  const call = (name: "finish" | "note", input: object) => (tools[name].execute as unknown as (i: object, o: object) => Promise<Record<string, unknown>>)(input, { toolCallId: "t", messages: [] });
  return { ctx, call };
}
const done = { status: "done", summary: "Asked Leo for $300.", ruleChecks: [] };

describe("completion check", () => {
  it("sends the doer back once with what is missing, then lets it finish", async () => {
    const review = vi.fn(async () => ({ complete: false, missing: ["Request Noor's share", "Request Theo's share"] }));
    const s = setup(review);
    const first = await s.call("finish", done);
    expect(first.ok).toBe(false);
    expect(String(first.message)).toContain("Request Noor's share");
    expect(s.ctx.finished).toBeUndefined();
    expect((await s.call("finish", done)).ok).toBe(true);
    expect(s.ctx.finished).toMatchObject({ status: "done" });
    expect(review).toHaveBeenCalledTimes(1);
  });
  it("a complete run finishes at once", async () => {
    const s = setup(async () => ({ complete: true, missing: [] }));
    expect((await s.call("finish", done)).ok).toBe(true);
  });
  it("note keeps what was written and returns all of it", async () => {
    const s = setup(undefined);
    await s.call("note", { text: "Cabin $1,200 paid by Kai (email)" });
    expect((await s.call("note", { text: "Leo paid $180 groceries (chat)" })).notes).toEqual(["Cabin $1,200 paid by Kai (email)", "Leo paid $180 groceries (chat)"]);
  });
});
