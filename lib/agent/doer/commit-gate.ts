import type { Approval, PaymentIntent, Store } from "../../trust/contracts";
import { authorizeCommit, type CommitResult } from "../../trust/commit";
import { parseCents, type PageRead } from "./page";

export type CommitCtx = { runId: string; store: Store; intent?: PaymentIntent; approval?: Approval; formAtProposal?: string };

/**
 * Before a sensitive click: rebuild what the page shows right now, by code, and ask authorizeCommit.
 * Amount = the form's amount input. Payee = the intent's payee, only while that text is still on the page.
 * If the page changed after approval the hash differs and the click is blocked.
 * The whole form must also still be as it was when the payment was proposed, so a switch to a
 * fee-bearing method or a ticked add-on after approval is blocked. This runs before the approval is spent.
 */
export async function checkCommit(ctx: CommitCtx, read: () => Promise<PageRead>): Promise<CommitResult> {
  const page = await read();
  if (ctx.approval && ctx.formAtProposal !== undefined && page.form !== ctx.formAtProposal)
    return { ok: false, reason: "the form changed after the payment was approved (method, add-ons or another field)" };
  const payeeOnPage = ctx.intent && page.text.toLowerCase().includes(ctx.intent.payee.trim().toLowerCase());
  const current = { payee: payeeOnPage ? ctx.intent!.payee : "", amountCents: parseCents(page.amount), currency: "USD" as const };
  return authorizeCommit({ runId: ctx.runId, current, approval: ctx.approval }, ctx.store);
}
