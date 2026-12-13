import { describe, expect, it } from "vitest";
import { splitCosts } from "@/lib/agent/doer/split";

describe("splitCosts", () => {
  it("nets what each person paid and already sent", () => {
    const r = splitCosts({
      people: ["Kai", "Leo", "Noor", "Theo"],
      costs: [{ paidBy: "Kai", amount: 1200 }, { paidBy: "Leo", amount: 180 }],
      alreadySent: [{ from: "Noor", to: "Kai", amount: 100 }],
    });
    expect(r).toMatchObject({ total: 1380, share: 345 });
    expect("transfers" in r && r.transfers).toEqual([
      { from: "Leo", to: "Kai", amount: 165 }, { from: "Noor", to: "Kai", amount: 245 }, { from: "Theo", to: "Kai", amount: 345 },
    ]);
  });
  it("rejects a name that is not in the group", () => {
    expect(splitCosts({ people: ["Kai", "Leo"], costs: [{ paidBy: "Bob", amount: 1 }] })).toHaveProperty("error");
  });
});
