import type { Approval, PaymentIntent, Store } from "../../trust/contracts";
import { authorizeCommit, type CommitResult } from "../../trust/commit";
import { parseCents, type PageRead } from "./page";

export type CommitCtx = { runId: string; store: Store; intent?: PaymentIntent; approval?: Approval };

/**
 * Before a sensitive click: rebuild what the page shows right now, by code, and ask authorizeCommit.
 * Amount = the form's amount input. Payee = the intent's payee, only while that text is still on the page.
 * If the page changed after approval the hash differs and the click is blocked.
 */
export async function checkCommit(ctx: CommitCtx, read: () => Promise<PageRead>): Promise<CommitResult> {
  const page = await read();
  const payeeOnPage = ctx.intent && page.text.toLowerCase().includes(ctx.intent.payee.trim().toLowerCase());
  const current = { payee: payeeOnPage ? ctx.intent!.payee : "", amountCents: parseCents(page.amount), currency: "USD" as const };
  return authorizeCommit({ runId: ctx.runId, current, approval: ctx.approval }, ctx.store);
}
