import { describe, expect, it } from "vitest";
import { ChatConfirmer, parseAskThresholdsByFunds } from "@/lib/trust/confirmers/chat";

const RULE = "| R1 | Ask Kai before any single payment over **$300 personal** or **$1,000 company**. |";
const intent = (amountCents: number) => ({ runId: "r", id: "i", payee: "BayAir", amountCents, instruction: "Book flights." }) as never;

describe("approval threshold by whose money it is", () => {
  it("reads both thresholds from the rule", () => {
    expect(parseAskThresholdsByFunds(RULE)).toEqual({ personal: 30000, company: 100000 });
  });
  it("a company cost under the company threshold needs no ask; over it still asks", async () => {
    const asked: string[] = [];
    const c = new ChatConfirmer({ askThresholdCents: 30000, thresholdFor: async () => 100000, post: async (t) => (asked.push(t), "") });
    expect(await c.confirm(intent(88000))).toEqual({ ok: true });
    expect(asked).toEqual([]);
    expect(await c.confirm(intent(420000))).toEqual({ ok: false, why: "no_answer" });
  });
  it("falls back to the lowest threshold when the judgement fails", async () => {
    const c = new ChatConfirmer({ askThresholdCents: 30000, thresholdFor: async () => { throw new Error("x"); }, post: async () => "" });
    expect(await c.confirm(intent(88000))).toEqual({ ok: false, why: "no_answer" });
  });
});
