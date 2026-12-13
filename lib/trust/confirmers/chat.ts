// Benchmark-mode confirmer. Stub until it is wired to the bench chat app.
import type { ConfirmResult, Confirmer, PaymentIntent } from "@/contracts/types";

export class ChatConfirmer implements Confirmer {
  async confirm(_intent: PaymentIntent): Promise<ConfirmResult> {
    return { ok: false, why: "no_answer" };
  }
}
