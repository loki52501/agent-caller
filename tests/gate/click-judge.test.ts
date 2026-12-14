import { describe, expect, it } from "vitest";
import { judgeable } from "@/lib/agent/gatekeeper/click-judge";

describe("what the click judge may see", () => {
  it("never a label that names money", () => {
    for (const l of ["Pay now", "Buy tickets", "Place order", "Purchase", "Donate $5", "Transfer funds"]) expect(judgeable(l, { text: "Flights $253" })).toBe(false);
  });
  it("never a page with card fields", () => {
    expect(judgeable("Confirm", { text: "Review", form: "#cc | text | Card number" })).toBe(false);
    expect(judgeable("Book", { text: "Enter your card number and CVV" })).toBe(false);
    expect(judgeable("Continue", { text: "Review your order", cardFields: true })).toBe(false);
  });
  it("never a page that names a stored way to pay, however far down", () => {
    const filler = "Menu ".repeat(2000);
    expect(judgeable("Subscribe", { text: `${filler} Billed $9.99/month to Visa ending 4242` })).toBe(false);
    expect(judgeable("Subscribe", { text: "Plan $9.99 a month. Card on file •••• 4242" })).toBe(false);
    expect(judgeable("Subscribe", { text: "Pro $19.00 USD per year. Subscriptions powered by Paddle." })).toBe(true);
  });
  it("a step-forward label on a results page", () => {
    expect(judgeable("Book", { text: "SFO to DEL from $1,499", form: "#from | text | From" })).toBe(true);
    expect(judgeable("Select", { text: "Fares" })).toBe(true);
  });
});

describe("what the judge may see before a payment is proposed", () => {
  it("includes Subscribe and Checkout, which usually open the next step", () => {
    expect(judgeable("SUBSCRIBE", { text: "Pro $19.00 per year" })).toBe(true);
    expect(judgeable("Proceed to checkout", { text: "Cart total $40" })).toBe(true);
  });
});

import { buttonCents } from "@/lib/agent/doer/commit-gate";
describe("amounts written without a dollar sign", () => {
  it("reads USD 19.00 on the control itself", () => {
    expect(buttonCents("I agree to pay USD 19.00 each year until I cancel.\nCheck the box to load secure ")).toBe(1900);
    expect(buttonCents("Pay 19.00 USD")).toBe(1900);
    expect(buttonCents("Pay $4,200.00")).toBe(420000);
    expect(buttonCents("Pay $19.00 or USD 49.00")).toBe(-1);
    expect(buttonCents("Subscribe")).toBe(-1);
  });
});

import { moneyIn } from "@/lib/agent/doer/commit-gate";
import { payeeShown } from "@/lib/agent/doer/page";
describe("reading the page for an approved click", () => {
  it("does not take a comma after USD for a second amount", () => {
    expect([...moneyIn("Pro $19.00 USD, billed annually")]).toEqual([1900]);
    expect([...moneyIn("USD 19.00 each year")]).toEqual([1900]);
    expect([...moneyIn("no price here, USD, nothing")]).toEqual([]);
  });
  it("finds the payee in the body, the title or the site's own name", () => {
    const page = { url: "https://letterboxd.com/pro/", text: "Pro plan. No ads.", amount: null, title: "Upgrade to Letterboxd Pro • Letterboxd" };
    expect(payeeShown(page, "Letterboxd Pro")).toBe(true);
    expect(payeeShown({ ...page, title: "Upgrade" }, "Letterboxd")).toBe(true);
    expect(payeeShown({ ...page, title: "Upgrade" }, "Paddle")).toBe(false);
    expect(payeeShown(page, "")).toBe(false);
  });
});
