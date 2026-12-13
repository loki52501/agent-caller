// Phones the user, reads out payee and amount, and waits for the keypad passcode.
import type { ConfirmResult, Confirmer, PaymentIntent, Store } from "@/contracts/types";
import { setVoiceDeps } from "@/lib/channels/voice/deps";
import { registerCall } from "@/lib/channels/voice/registry";
import { placeCall, type TwilioConfig } from "@/lib/channels/voice/twilio";

export type VoiceConfirmerOptions = {
  store: Store;
  twilio: TwilioConfig;
  to: string;
  publicBaseUrl: string;
  fetch?: typeof fetch;
  noAnswerMs?: number;
};

export class VoiceConfirmer implements Confirmer {
  constructor(private opts: VoiceConfirmerOptions) {
    setVoiceDeps({ store: opts.store });
  }

  async confirm(intent: PaymentIntent): Promise<ConfirmResult> {
    const { twilio, to, noAnswerMs = 45_000 } = this.opts;
    const base = this.opts.publicBaseUrl.replace(/\/$/, "");
    const { call, result } = registerCall(intent);
    const timer = setTimeout(() => call.settle({ ok: false, why: "no_answer" }), noAnswerMs);
    placeCall(twilio, {
      to,
      twimlUrl: `${base}/api/voice/answer?token=${call.token}`,
      statusUrl: `${base}/api/voice/status?token=${call.token}`,
    }, this.opts.fetch).catch(() => call.settle({ ok: false, why: "no_answer" }));
    try {
      return await result;
    } finally {
      clearTimeout(timer);
    }
  }
}
