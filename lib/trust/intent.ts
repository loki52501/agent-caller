import { randomUUID } from "node:crypto";
import { intentHash } from "../../contracts/fakes";
import type { PaymentIntent } from "./contracts";

export type IntentFields = Omit<PaymentIntent, "id" | "hash" | "createdAt">;

export function makeIntent(fields: IntentFields, now: () => Date = () => new Date()): PaymentIntent {
  const hash = intentHash(fields.payee, fields.amountCents, fields.currency, fields.runId);
  return { ...fields, id: randomUUID(), hash, createdAt: now().toISOString() };
}
