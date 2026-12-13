import { randomUUID } from "node:crypto";
import type { Approval, Confirmer, GateDecision, GateState, PaymentIntent, Store } from "../../trust/contracts";
import { intentHash } from "../../trust/contracts";
import { checkSpend, pageMismatch, type Limits } from "../../trust/policy";

export type GateDeps = {
  store: Store;
  confirmer: Confirmer;
  limits: Limits;
  /** The gatekeeper's own fresh page text. */
  snapshot: () => Promise<string>;
  /** The model: it can refuse, never approve. */
  objector: (intent: PaymentIntent) => Promise<{ objects: boolean; reason?: string }>;
  now?: () => Date;
  method?: Approval["method"];
};

const APPROVAL_TTL_MS = 5 * 60 * 1000;

export async function runGate(intent: PaymentIntent, deps: GateDeps): Promise<GateDecision> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const step = (tool: string, output: unknown, verified?: boolean) =>
    store.recordStep({
      runId: intent.runId, persona: "gatekeeper", tool, input: { intentId: intent.id }, output,
      kind: verified === undefined ? "tool_call" : "verify", ...(verified === undefined ? {} : { verified }),
    });
  const finish = async (state: GateState, reasons: string[], approval?: Approval) => {
    const d: GateDecision = { intentId: intent.id, state, reasons, ...(approval ? { approval } : {}) };
    await store.saveDecision(d);
    return d;
  };

  await store.saveIntent(intent);
  const amountUsd = intent.amountCents / 100;

  const hashOk = intent.hash === intentHash(intent.payee, intent.amountCents, intent.currency, intent.runId);
  const spent = await store.spentTodayCents(intent.userId);
  const spend = hashOk
    ? checkSpend({ payee: intent.payee, amountUsd }, spent / 100, deps.limits)
    : { ok: false as const, reason: "Intent hash does not match its fields." };
  await step("policy", spend);
  if (!spend.ok) return finish("refused_policy", [spend.reason]);

  const mismatch = pageMismatch(await deps.snapshot(), intent.payee, amountUsd);
  await step("page", { mismatch: mismatch ?? null }, !mismatch);
  if (mismatch) return finish("refused_page", [mismatch]);

  const verdict = await deps.objector(intent);
  await step("model", verdict);
  if (verdict.objects) return finish("refused_model", [verdict.reason ?? "The model objected."]);

  const answer = await deps.confirmer.confirm(intent);
  await step("confirm", answer.ok ? { ok: true } : { ok: false, why: answer.why });
  if (!answer.ok) {
    if (answer.why === "declined") return finish("no_answer", ["The user declined."]);
    return finish(answer.why, [`Confirmation failed: ${answer.why}.`]);
  }

  const approvedAt = now();
  const approval: Approval = {
    id: randomUUID(), intentId: intent.id, intentHash: intent.hash, method: deps.method ?? "voice_passcode",
    approvedAt: approvedAt.toISOString(), expiresAt: new Date(approvedAt.getTime() + APPROVAL_TTL_MS).toISOString(),
  };
  return finish("approved", ["All four checks passed."], approval);
}
