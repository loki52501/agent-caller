import { describe, expect, it } from "vitest";
import { judgeable } from "@/lib/agent/gatekeeper/click-judge";

describe("what the click judge may see", () => {
  it("never a label that names money", () => {
    for (const l of ["Pay now", "Buy tickets", "Place order", "Checkout", "Add to cart", "Subscribe"]) expect(judgeable(l, { text: "Flights $253" })).toBe(false);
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
