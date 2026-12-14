import type { Approval, PaymentIntent, Store } from "../../trust/contracts";
import { authorizeCommit, type CommitResult } from "../../trust/commit";
import { isSensitiveLabel } from "../../trust/policy";
import { parseCents, type PageRead } from "./page";

const MONEY_SHOWN = /[$€£]\s?\d|\b\d[\d,]*\.\d{2}\s?(usd|eur|gbp)\b/i;
/** Substrings, not words, so "cancellation" and "payments" count too. */
const MONEY_OR_IRREVERSIBLE = /pay|send|transfer|cancel|unsubscri|terminat|disput|delet|close|purchas|buy|checkout|order|authori|refund|withdraw|wire|charge|deposit/i;

/**
 * A booking or form "Confirm"/"Submit"/"Book"/"Register" with no money anywhere on the page moves no money, so it needs no payment approval.
 * Only those words qualify: a label that also names money or an irreversible change stays gated,
 * and so does any page that shows a price or has an amount field filled in.
 */
function confirmsWithoutMoney(label: string, page: PageRead): boolean {
  if (!/\b(confirm|submit|book|reserve|register|rsvp|sign ?up|enrol+)\b/i.test(label) || MONEY_OR_IRREVERSIBLE.test(label)) return false;
  return !showsMoney(page);
}

const showsMoney = (page: PageRead): boolean => !!page.amount?.trim() || MONEY_SHOWN.test(page.text);
const MONEY_LABEL = /pay|purchas|buy|checkout|order|transfer|wire|withdraw|deposit|charge|refund|add to cart/i;

/** The one-tap path (live mode) is for commits that move no money: no price or amount on the page, no money word in the label. */
export const movesNoMoney = (label: string, page: PageRead): boolean => !MONEY_LABEL.test(label) && !showsMoney(page);

/**
 * Bench only: cancelling, disputing, claiming or reporting stops money going out or asks for it back, so a click the chore asked for needs no payment approval,
 * even though the page shows the price being cancelled. A label that also pays, buys, orders or moves money stays gated.
 */
function stopsCharges(label: string): boolean {
  return /\b(cancel\w*|unsubscribe|terminate|dispute|claim|report|refund)\b/i.test(label) && !/pay|buy|purchas|order|checkout|transfer|send|wire|withdraw|deposit|fee/i.test(label);
}

const EXTRA_COMMIT = /\b(register|sign ?up|book|reserve|rsvp|subscribe|enrol+|apply|get tickets?|add to cart|place order)\b/i;

/** Public actions on a social site (LinkedIn): others see them, so live runs ask the user first. */
const SOCIAL_COMMIT = /\b(connect|follow|post|repost|comment|endorse|like|react|accept|ignore|invite|send invitations?|send now)\b/i;

/** The trust policy's commit labels plus the ones a general web agent meets: booking, registering, signing up; in live runs also social actions. */
export const isCommitLabel = (label: string, live = false): boolean =>
  isSensitiveLabel(label) || EXTRA_COMMIT.test(label.trim()) || (live && SOCIAL_COMMIT.test(label.trim()) && !/cookie/i.test(label));

/**
 * A page with no amount field (pick a flight, a plan): the amount is $0 only when every chosen option's own row says
 * so (No charge, Free, $0.00) and shows no price. Anything else is -1, which never matches an approval.
 */
export function chosenCents(chosen: string[] | undefined): number {
  if (!chosen?.length) return -1;
  const free = chosen.every((row) => /no charge|\bfree\b|\$\s?0(\.00)?\b/i.test(row) && !/\$\s?(0*[1-9]|0\.(0[1-9]|[1-9]))/.test(row));
  return free ? 0 : -1;
}

export type CommitCtx = { runId: string; store: Store; intent?: PaymentIntent; approval?: Approval; formAtProposal?: string };

/**
 * Before a sensitive click: rebuild what the page shows right now, by code, and ask authorizeCommit.
 * Amount = the form's amount input. Payee = the intent's payee, only while it is still on the page, as text or as a form value
 * (ParaBank types the payee into an input, so it never appears as page text).
 * If the page changed after approval the hash differs and the click is blocked.
 * The whole form must also still be as it was when the payment was proposed, so a switch to a
 * fee-bearing method or a ticked add-on after approval is blocked. This runs before the approval is spent.
 * `label` is passed only in the sandbox benchmark: on real sites every commit (book, register, submit) stays behind the gate.
 */
/** "Pay $4,200.00" -> 420000 when the button itself states one amount; otherwise -1. */
export function buttonCents(button: string | undefined): number {
  const seen = moneyIn(button);
  return seen.size === 1 ? [...seen][0] : -1;
}

/** Every dollar amount a piece of text states, in cents: "$19.00", "US$19", "USD 19.00", "19.00 USD". */
export function moneyIn(text: string | undefined): Set<number> {
  const out = new Set<number>();
  for (const m of (text ?? "").matchAll(/(?:US\$|\$|USD\s?)\s?([\d,]+(?:\.\d{2})?)|([\d,]+\.\d{2})\s?USD/gi)) out.add(parseCents(m[1] ?? m[2]));
  return out;
}

/** `button` is the clicked control's label in every mode; it states the amount on pages with no amount field. */
/**
 * A button with no price on it ("Subscribe", "Place order") on a page with no amount field: the amount is taken from
 * the text of the button's own card or row, and only when that text states exactly one price and it is the approved one.
 * Two prices in the card, or a different one, is -1, which never matches an approval.
 */
export function nearCents(near: string | undefined, approvedCents: number | undefined): number {
  if (!near || approvedCents === undefined) return -1;
  const seen = moneyIn(near);
  return seen.size === 1 && seen.has(approvedCents) ? approvedCents : -1;
}

export async function checkCommit(ctx: CommitCtx, read: () => Promise<PageRead>, label?: string, button?: string, near?: string): Promise<CommitResult> {
  const page = await read();
  if (label !== undefined && !ctx.intent && (confirmsWithoutMoney(label, page) || stopsCharges(label))) return { ok: true };
  if (ctx.approval && ctx.formAtProposal !== undefined && page.form !== ctx.formAtProposal)
    return { ok: false, reason: "the form changed after the payment was approved (method, account, add-ons or another field). Fill every field first, then call propose_payment again once to re-check it" };
  const payee = ctx.intent?.payee.trim().toLowerCase();
  const formValues = (): string[] => {
    try { return (JSON.parse(page.form ?? "[]") as [string, string][]).map(([, v]) => String(v ?? "").trim().toLowerCase()); } catch { return []; }
  };
  const payeeOnPage = !!payee && (page.text.toLowerCase().includes(payee) || formValues().includes(payee));
  const current = { payee: payeeOnPage ? ctx.intent!.payee : "", amountCents: page.amount !== null ? parseCents(page.amount) : buttonCents(button ?? label) >= 0 ? buttonCents(button ?? label) : chosenCents(page.chosen) >= 0 ? chosenCents(page.chosen) : nearCents(near, ctx.intent?.amountCents), currency: "USD" as const };
  return authorizeCommit({ runId: ctx.runId, current, approval: ctx.approval }, ctx.store);
}
