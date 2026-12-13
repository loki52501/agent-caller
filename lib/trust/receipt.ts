import type { PaymentIntent, Receipt } from "./contracts";

export function checkReceipt(intent: PaymentIntent, receipt: Receipt): "receipt_ok" | "receipt_mismatch" {
  const same =
    receipt.payee.trim().toLowerCase() === intent.payee.trim().toLowerCase() && receipt.amountCents === intent.amountCents;
  return same ? "receipt_ok" : "receipt_mismatch";
}
