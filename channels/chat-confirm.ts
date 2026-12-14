// Payment confirmation over chat, for when no phone call is possible.
// The gate asks, the user replies "APPROVE <passcode>", and the reply is caught
// before any model, log, store or trace, then deleted. The passcode goes only to
// store.checkPasscode. Weaker than the phone call, because the reply sits in chat
// history until it is deleted, so the call stays the first choice.
import type { ConfirmResult, Confirmer, PaymentIntent, Store } from "../contracts/types";

type Pending = { intent: PaymentIntent; settle: (r: ConfirmResult) => void; timer: NodeJS.Timeout };

export function createChatConfirm(opts: { store: Store; send: (userId: string, text: string) => Promise<void>; timeoutMs?: number }) {
  const pending = new Map<string, Pending>();
  const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

  const confirmer: Confirmer = {
    confirm(intent) {
      return new Promise<ConfirmResult>((resolve) => {
        pending.get(intent.userId)?.settle({ ok: false, why: "declined" });
        const settle = (r: ConfirmResult) => {
          const p = pending.get(intent.userId);
          if (p?.intent.id !== intent.id) return;
          clearTimeout(p.timer);
          pending.delete(intent.userId);
          resolve(r);
        };
        const timer = setTimeout(() => settle({ ok: false, why: "no_answer" }), opts.timeoutMs ?? 180_000);
        pending.set(intent.userId, { intent, settle, timer });
        // Built from the intent's fields by code, so a web page cannot change what the user is asked.
        void opts
          .send(intent.userId, `Approval needed: I am about to pay ${usd(intent.amountCents)} to ${intent.payee}.\nReply here with APPROVE followed by your passcode, for example: APPROVE 1234. Reply NO to cancel. There is no phone call for this one. I will delete your reply.`)
          .catch(() => settle({ ok: false, why: "no_answer" }));
      });
    },
  };

  /** Call first on every inbound message. Consumes APPROVE and NO replies while a payment is waiting. */
  async function intercept(m: { userId: string; text: string }): Promise<{ consumed: boolean; reply?: string }> {
    const p = pending.get(m.userId);
    // Anything that starts with APPROVE is taken here, whatever follows ("APPROVE 1234 thanks", "approve: 12 34"), and
    // so is a bare run of digits while a payment is waiting: a passcode must never reach a model or the history.
    const starts = /^\s*APPROVE\b/i.test(m.text);
    const bare = Boolean(p) && /^\s*\d[\d\s-]{2,10}\d\s*$/.test(m.text);
    // The passcode is the first run of digits after APPROVE (it is typed on a keypad elsewhere, so it is digits).
    const code = starts ? (/^\s*APPROVE\b\D*(\d[\d\s-]*\d|\d)/i.exec(m.text)?.[1] ?? "").replace(/\D/g, "") : bare ? m.text.replace(/\D/g, "") : "";
    const approve = starts || bare ? [m.text, code] : null;
    if (approve) {
      // Consumed even with nothing pending, so a stray passcode never reaches a model or a log.
      if (!p) return { consumed: true, reply: "Nothing is waiting for approval." };
      const verdict = approve[1] ? await opts.store.checkPasscode(m.userId, approve[1]) : "wrong";
      if (verdict === "ok") {
        p.settle({ ok: true });
        return { consumed: true, reply: "Approved." };
      }
      if (verdict === "locked") {
        p.settle({ ok: false, why: "locked" });
        return { consumed: true, reply: "Too many wrong passcodes. The payment is cancelled and approvals are locked for 15 minutes." };
      }
      return { consumed: true, reply: "That passcode is not right. Try again, or reply NO to cancel." };
    }
    // "Yes", "I agree" or "go ahead" is not an approval: only the passcode is. Say exactly what to send.
    if (p && /^\s*(yes|yep|yeah|ok(ay)?|sure|i agree|agree|agreed|go ?ahead|do it|confirm|approved?|pay( it)?|proceed)\s*[.!]*\s*$/i.test(m.text))
      return { consumed: true, reply: `To approve ${usd(p.intent.amountCents)} to ${p.intent.payee}, reply APPROVE followed by your passcode, for example: APPROVE 1234. Reply NO to cancel.` };
    if (p && /^\s*(NO|CANCEL|STOP)\s*$/i.test(m.text)) {
      p.settle({ ok: false, why: "declined" });
      return { consumed: true, reply: "Cancelled. Nothing was paid." };
    }
    return { consumed: false };
  }

  return { confirmer, intercept };
}
