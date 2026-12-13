import { describe, expect, it } from "vitest";
import { runWithImprovement } from "../agent/improve";
import { FakeConfirmer, MemoryStore } from "../contracts/fakes";
import type { ChoreRequest, Report, RunChore } from "../contracts/types";

const req: ChoreRequest = { runId: "r1", userId: "demo", instruction: "pay my rent", workspaceDir: "/w", mode: "live" };
const report = (runId: string, status: Report["status"], summary: string, extra: Partial<Report> = {}): Report => ({
  runId,
  status,
  summary,
  ruleChecks: [],
  ...extra,
});

/** A chore runner that returns the scripted reports in order and records what lessons it was given. */
function scripted(reports: Array<(runId: string) => Report>) {
  const lessonsSeen: string[][] = [];
  const runIds: string[] = [];
  const run: RunChore = async (r, deps) => {
    lessonsSeen.push(await deps.store.lessonsFor(r.userId));
    runIds.push(r.runId);
    return reports[runIds.length - 1](r.runId);
  };
  return { run, lessonsSeen, runIds };
}
const deps = () => ({ store: new MemoryStore(), confirmer: new FakeConfirmer() });

describe("runWithImprovement", () => {
  it("runs once when the chore succeeds", async () => {
    const s = scripted([(id) => report(id, "done", "Paid.")]);
    const plan = await runWithImprovement(s.run, req, deps());
    expect(s.runIds).toEqual(["r1"]);
    expect(plan.mistakes).toEqual([]);
    expect(plan.final.status).toBe("done");
  });

  it("tells the second attempt what the first one got wrong", async () => {
    const s = scripted([
      (id) => report(id, "failed", "Could not find the pay form.", { ruleChecks: [{ rule: "R3", ok: false, evidence: "payee not checked against the lease" }] }),
      (id) => report(id, "done", "Paid."),
    ]);
    const d = deps();
    d.store.lessons.set("demo", ["read the lease first"]);
    const saved: string[] = [];
    const plan = await runWithImprovement(s.run, req, d, { onMistake: async (m) => void saved.push(m.what) });
    expect(s.runIds).toEqual(["r1", "r1-retry1"]);
    expect(s.lessonsSeen[0]).toEqual(["read the lease first"]);
    expect(s.lessonsSeen[1]).toHaveLength(2);
    expect(s.lessonsSeen[1][1]).toContain("Could not find the pay form.");
    expect(s.lessonsSeen[1][1]).toContain("rule not kept: R3");
    expect(saved).toEqual(["Could not find the pay form."]);
    expect(plan.final.status).toBe("done");
  });

  it("does not retry a refusal, because the gate saying no is not a mistake", async () => {
    const s = scripted([(id) => report(id, "refused", "The user declined on the phone.")]);
    const plan = await runWithImprovement(s.run, req, deps());
    expect(s.runIds).toEqual(["r1"]);
    expect(plan.mistakes).toEqual([]);
  });

  it("stops after the allowed number of attempts", async () => {
    const s = scripted([(id) => report(id, "failed", "a"), (id) => report(id, "failed", "b"), (id) => report(id, "failed", "c")]);
    const plan = await runWithImprovement(s.run, req, deps(), { maxAttempts: 2 });
    expect(s.runIds).toHaveLength(2);
    expect(plan.final.summary).toBe("b");
  });

  it("never retries once a receipt exists, even if the report says failed", async () => {
    const d = deps();
    const s = scripted([
      (id) => {
        d.store.receipts.set("r1", { receiptId: "RCPT-1", payee: "BayRent", amountCents: 245000 });
        return report(id, "failed", "Paid, but the final report could not be sent.");
      },
      (id) => report(id, "done", "Paid again."),
    ]);
    await runWithImprovement(s.run, req, d);
    expect(s.runIds).toEqual(["r1"]);
  });
});
