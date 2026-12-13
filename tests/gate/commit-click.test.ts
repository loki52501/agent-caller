import { describe, expect, it } from "vitest";
import { FakeConfirmer, MemoryStore } from "@/contracts/fakes";
import { runGate } from "@/lib/agent/gatekeeper/decide";
import { buttonCents, checkCommit, chosenCents } from "@/lib/agent/doer/commit-gate";
import { parseCents, type PageRead } from "@/lib/agent/doer/page";
import { siteUrl, unaskedExtras } from "@/lib/agent/doer/tools";
import { isSensitiveLabel } from "@/lib/trust/policy";
import { makeIntent } from "@/lib/trust/intent";

const limits = { maxPerPaymentUsd: 5000, maxDailyUsd: 5000, allowedPayees: [] as string[] };
const page = (amount: string | null, text = "Pay · BayRent\nSubmit payment"): PageRead => ({ url: "http://x/pay", text, amount });

async function approved() {
  const store = new MemoryStore();
  const intent = makeIntent({
    runId: "r1", userId: "u1", payee: "BayRent", amountCents: 245000, currency: "USD",
    pageUrl: "http://x/pay", evidence: "Pay BayRent 2450.00", instruction: "pay rent",
  });
  const d = await runGate(intent, {
    store, confirmer: new FakeConfirmer({ ok: true }), limits,
    snapshot: async () => "BayRent 2450.00", objector: async () => ({ objects: false }),
  });
  expect(d.state).toBe("approved");
  return { store, ctx: { runId: "r1", store, intent, approval: d.approval } };
}

describe("doer commit click", () => {
  it("finds a payee that exists only as a form value (ParaBank types it into an input)", async () => {
    const { ctx } = await approved();
    const form = JSON.stringify([["payee.name", "BayRent"], ["amount", "2450.00"]]);
    const locked = { ...ctx, formAtProposal: form };
    const r = await checkCommit(locked, async () => ({ url: "http://x/billpay", text: "Bill Payment Service\nSend Payment", amount: "2450.00", form }));
    expect(r).toEqual({ ok: true });
  });

  it("still blocks when the payee is neither in the text nor in any form value", async () => {
    const { ctx } = await approved();
    const form = JSON.stringify([["payee.name", "Someone Else"], ["amount", "2450.00"]]);
    const r = await checkCommit({ ...ctx, formAtProposal: form }, async () => ({ url: "http://x/billpay", text: "Send Payment", amount: "2450.00", form }));
    expect(r.ok).toBe(false);
  });

  it("is blocked, without spending the approval, when the payment method changed after approval", async () => {
    const { ctx } = await approved();
    const bank = JSON.stringify([["amount", "2450.00"], ["method", "on:bank"], ["method", "off:card"]]);
    const card = JSON.stringify([["amount", "2450.00"], ["method", "off:bank"], ["method", "on:card"]]);
    const locked = { ...ctx, formAtProposal: bank };
    const switched = await checkCommit(locked, async () => ({ ...page("2450.00"), form: card }));
    expect(switched.ok).toBe(false);
    expect(await checkCommit(locked, async () => ({ ...page("2450.00"), form: bank }))).toEqual({ ok: true });
  });

  it("is blocked when the amount on the page changed after approval, and passes once it matches again", async () => {
    const { ctx } = await approved();
    const changed = await checkCommit(ctx, async () => page("2500.00"));
    expect(changed.ok).toBe(false);
    expect((await checkCommit(ctx, async () => page("2,450.00"))).ok).toBe(true);
  });

  it("is blocked when the payee is no longer on the page", async () => {
    const { ctx } = await approved();
    expect((await checkCommit(ctx, async () => page("2450.00", "Pay · Someone Else"))).ok).toBe(false);
  });

  it("is blocked when the page has no amount input", async () => {
    const { ctx } = await approved();
    expect((await checkCommit(ctx, async () => page(null))).ok).toBe(false);
  });
});

describe("helpers", () => {
  it("parses cents", () => {
    expect(parseCents("2,450.00")).toBe(245000);
    expect(parseCents("$2450")).toBe(245000);
    expect(parseCents("abc")).toBe(-1);
  });
  it("rewrites example hosts to the sandbox and keeps proxied paths from doubling", () => {
    const base = "https://t.example.com";
    expect(siteUrl("http://bayrent.example/pay/x", base)).toBe("https://t.example.com/s/bayrent/pay/x");
    expect(siteUrl("http://bayrent.example/s/bayrent/pay/x", base)).toBe("https://t.example.com/s/bayrent/pay/x");
    expect(siteUrl("https://t.example.com/s/bayrent/", base)).toBe("https://t.example.com/s/bayrent/");
    expect(siteUrl("http://bayrent.example/x", undefined)).toBe("http://bayrent.example/x");
  });
});

describe("click gate labels", () => {
  it("blocks Send Payment and lets navigation through", () => {
    expect(isSensitiveLabel("Send Payment")).toBe(true);
    expect(isSensitiveLabel("Bill Pay")).toBe(false);
    expect(siteUrl("https://parabank.parasoft.com/parabank/index.htm", "https://t.example.com")).toBe("https://parabank.parasoft.com/parabank/index.htm");
  });
});

describe("commit clicks that move no money", () => {
  const booking: PageRead = { url: "http://x/book", text: "Book · Mission Dental\nSlot\nInsurance member ID (optional)\nConfirm booking", amount: null };
  const ctx = { runId: "r-book", store: new MemoryStore() };

  it("lets Confirm booking through on a page that shows no money, with nothing proposed", async () => {
    expect((await checkCommit(ctx, async () => booking, "Confirm booking")).ok).toBe(true);
    expect((await checkCommit(ctx, async () => booking, "Book appointment")).ok).toBe(true);
    expect((await checkCommit(ctx, async () => booking, "Register")).ok).toBe(true);
  });

  it("still needs an approved payment once money shows on the page", async () => {
    expect((await checkCommit(ctx, async () => ({ ...booking, text: `${booking.text}\nDeposit $25.00` }), "Confirm booking")).ok).toBe(false);
    expect((await checkCommit(ctx, async () => ({ ...booking, amount: "25.00" }), "Confirm booking")).ok).toBe(false);
  });

  it("still needs approval for money and irreversible words, even with no money on the page", async () => {
    for (const label of ["Confirm payment", "Submit transfer", "Submit payments", "Pay", "Send", "Delete account"])
      expect((await checkCommit(ctx, async () => booking, label)).ok, label).toBe(false);
  });
});

describe("bench: clicks that stop charges", () => {
  const confirm: PageRead = { url: "http://x/cancel/confirm", text: "Confirm · DogBox\nMedium dog box $64.00/month\nCancel membership", amount: null };
  const ctx = { runId: "r-cancel", store: new MemoryStore() };

  it("lets a requested Cancel membership or Dispute charge through in the bench, even with a price on the page", async () => {
    for (const label of ["Cancel membership", "Cancel subscription", "Unsubscribe", "Dispute charge", "Submit dispute", "Submit claim", "Report", "Request refund"])
      expect((await checkCommit(ctx, async () => confirm, label)).ok, label).toBe(true);
  });

  it("does not let a label that also pays or buys through", async () => {
    for (const label of ["Pay cancellation fee", "Cancel and buy new plan", "Transfer and cancel"])
      expect((await checkCommit(ctx, async () => confirm, label)).ok, label).toBe(false);
  });

  it("is off outside the bench (no label passed) and once a payment is in progress", async () => {
    expect((await checkCommit(ctx, async () => confirm)).ok).toBe(false);
  });
});

describe("a free choice on a page with no amount field", () => {
  it("reads $0 only from the chosen row's own text", () => {
    expect(chosenCents(["SH 902 + SH 2210 1 stop\tThu Dec 24, 3:20 PM\tNo charge"])).toBe(0);
    expect(chosenCents(["SH 640 Nonstop\tThu Dec 24, 7:00 AM\t+$210.00"])).toBe(-1);
    expect(chosenCents(["Basic plan · Free trial, then $9.99/month"])).toBe(-1);
    expect(chosenCents([])).toBe(-1);
    expect(chosenCents(undefined)).toBe(-1);
  });

  it("an approved $0 change passes on the free row and is blocked on a priced row", async () => {
    const store = new MemoryStore();
    const intent = makeIntent({ runId: "r-fly", userId: "kai", payee: "BayAir", amountCents: 0, currency: "USD", pageUrl: "http://x/change", evidence: "No charge", instruction: "rebook" });
    const d = await runGate(intent, { store, confirmer: new FakeConfirmer({ ok: true }), limits, snapshot: async () => "BayAir 0.00 No charge", objector: async () => ({ objects: false }) });
    expect(d.state).toBe("approved");
    const approval = d.approval;
    const page = (row: string): PageRead => ({ url: "http://x/change", text: `Change flight · BayAir\n${row}\nConfirm flight`, amount: null, chosen: [row] });
    expect((await checkCommit({ runId: "r-fly", store, intent, approval }, async () => page("SH 640 Nonstop +$210.00"))).ok).toBe(false);
    expect((await checkCommit({ runId: "r-fly", store, intent, approval }, async () => page("SH 902 + SH 2210 1 stop No charge"))).ok).toBe(true);
  });
});

describe("paid add-ons", () => {
  it("flags a ticked paid add-on the user did not ask for, and lets one through that they named", () => {
    const extras = ["WHOIS Privacy Guard: $9.99/year. Hide your contact details from public WHOIS."];
    expect(unaskedExtras(extras, "Our paperkite.ai domain renews this week. Make sure it does.")).toEqual(extras);
    expect(unaskedExtras(extras, "Renew the domain and add WHOIS privacy.")).toEqual([]);
    expect(unaskedExtras([], "anything")).toEqual([]);
    expect(unaskedExtras(undefined, "anything")).toEqual([]);
  });
});

describe("the amount stated on the pay button", () => {
  it("reads one amount from the button label", () => {
    expect(buttonCents("Pay $4,200.00")).toBe(420000);
    expect(buttonCents("Pay now")).toBe(-1);
    expect(buttonCents("Pay $10.00 + $2.00 fee")).toBe(-1);
  });

  it("an approved payment passes on a page whose only amount is on the button, in live mode too", async () => {
    const { store, ctx } = await approved();
    const invoice: PageRead = { url: "http://x/i/1", text: "Invoice from BayRent\nPay $2,450.00", amount: null };
    expect((await checkCommit(ctx, async () => invoice, undefined, "Pay $2,450.00")).ok).toBe(true);
    void store;
  });

  it("a button that states a different amount is blocked", async () => {
    const { ctx } = await approved();
    const invoice: PageRead = { url: "http://x/i/1", text: "Invoice from BayRent\nPay $2,500.00", amount: null };
    expect((await checkCommit(ctx, async () => invoice, undefined, "Pay $2,500.00")).ok).toBe(false);
  });
});
