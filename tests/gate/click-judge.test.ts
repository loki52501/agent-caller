import { describe, expect, it } from "vitest";
import { judgeable } from "@/lib/agent/gatekeeper/click-judge";

describe("what the click judge may see", () => {
  it("never a label that names money", () => {
    for (const l of ["Pay now", "Buy tickets", "Place order", "Purchase", "Donate $5", "Transfer funds"]) expect(judgeable(l, { text: "Flights $253" })).toBe(false);
  });
  it("never a page with card fields", () => {
    expect(judgeable("Confirm", { text: "Review", form: "#cc | text | Card number" })).toBe(false);
    expect(judgeable("Book", { text: "Enter your card number and CVV" })).toBe(false);
  });
  it("a step-forward label on a results page", () => {
    expect(judgeable("Book", { text: "SFO to DEL from $1,499", form: "#from | text | From" })).toBe(true);
    expect(judgeable("Select", { text: "Fares" })).toBe(true);
  });
});

import { nearCents } from "@/lib/agent/doer/commit-gate";
describe("the price next to a bare button", () => {
  it("counts only when the card states exactly the approved price", () => {
    expect(nearCents("Pro $19.00* USD per year No ads SUBSCRIBE", 1900)).toBe(1900);
    expect(nearCents("Pro $19.00 Patron $49.00 SUBSCRIBE", 1900)).toBe(-1);
    expect(nearCents("Patron $49.00 USD per year SUBSCRIBE", 1900)).toBe(-1);
    expect(nearCents("SUBSCRIBE", 1900)).toBe(-1);
    expect(nearCents(undefined, 1900)).toBe(-1);
  });
  it("lets the judge see Subscribe and Checkout", () => {
    expect(judgeable("SUBSCRIBE", { text: "Pro $19.00 per year" })).toBe(true);
    expect(judgeable("Proceed to checkout", { text: "Cart total $40" })).toBe(true);
  });
});
