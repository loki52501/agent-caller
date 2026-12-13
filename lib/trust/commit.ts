import { intentHash, type Approval, type Store } from "./contracts";

export type CommitRequest = {
  runId: string;
  current: { payee: string; amountCents: number; currency: "USD" };
  approval?: Approval;
};

export type CommitResult = { ok: true } | { ok: false; reason: string };

/** Call right before any commit. Spends the approval on success. */
export async function authorizeCommit({ runId, current, approval }: CommitRequest, store: Store): Promise<CommitResult> {
  if (await store.findReceipt(runId)) return { ok: false, reason: "already paid" };
  if (!approval) return { ok: false, reason: "no approval" };
  if (intentHash(current.payee, current.amountCents, current.currency, runId) !== approval.intentHash) return { ok: false, reason: "approval is for a different payment" };
  if (!(await store.consumeApproval(approval.id, approval.intentHash))) return { ok: false, reason: "approval already used or expired" };
  return { ok: true };
}
