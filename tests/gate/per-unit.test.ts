import { describe, expect, it } from "vitest";
import { PER_UNIT_TOTAL_JS } from "@/lib/agent/doer/page";

const run = (els: { value: string; label: string }[]) =>
  new Function("document", `return ${PER_UNIT_TOTAL_JS}`)({ querySelectorAll: () => els.map((e) => ({ value: e.value, labels: [{ innerText: e.label }] })) });

describe("per-unit total", () => {
  it("multiplies the quantity by the unit price in its own label", () => {
    expect(run([{ value: "2", label: "Number of people ($440.00 per person)" }, { value: "Kai", label: "Your name" }])).toMatchObject({ total: "880.00" });
    expect(run([{ value: "3", label: "Tickets $1,200 each" }])).toMatchObject({ total: "3600.00" });
  });
  it("is null without exactly one priced quantity", () => {
    expect(run([{ value: "Kai", label: "Your name" }])).toBeNull();
    expect(run([{ value: "x", label: "People ($440.00 per person)" }])).toBeNull();
    expect(run([{ value: "2", label: "A ($1 each)" }, { value: "2", label: "B ($2 each)" }])).toBeNull();
  });
});
