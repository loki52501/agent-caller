// Text messages in. Twilio posts each inbound text here as a signed form.
//   a registered number  -> the same talking model as chat and calls, and the reply goes back by text
//   an invited number    -> the agent calls them back to set up an account (sign-up with no web page)
//   anyone else          -> one generic reply
// A text is never used to carry a passcode: approvals and sign-up passcodes happen on a keypad call.
import { validSignature } from "../lib/channels/voice/twilio";

export type SmsInboundOptions = {
  authToken: string;
  /** The exact public URL Twilio posts to, used to check the signature. */
  publicUrl: string;
  userForNumber: (number: string) => Promise<string | undefined>;
  hasInvite: (number: string) => Promise<boolean>;
  startSignup: (number: string) => Promise<boolean>;
  /** Called before the talking model, for replies that belong to something else, such as a form a chore asked for. */
  intercept?: (m: { userId: string; text: string; ref?: { smsSid: string } }) => Promise<{ consumed: boolean; reply?: string }>;
  converse: (userId: string, text: string) => Promise<string>;
  send: (to: string, text: string) => Promise<void>;
};

const LOOKS_SECRET = /\b(pass ?code|password|pin)\b.*\d{4,}|^\s*\d{4,8}\s*$/i;

export function createSmsInbound(opts: SmsInboundOptions) {
  const seen = new Set<string>(); // Twilio retries a webhook it thinks failed. Each message is handled once.

  /** `form` is the parsed body, `signature` the X-Twilio-Signature header. Always answers with empty TwiML. */
  async function handle(form: Record<string, string>, signature: string | null): Promise<{ status: number; xml: string }> {
    const empty = { status: 200, xml: "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>" };
    if (!validSignature(opts.authToken, opts.publicUrl, form, signature)) return { status: 403, xml: "<Response></Response>" };
    const from = form.From ?? "";
    const text = (form.Body ?? "").trim();
    const sid = form.MessageSid ?? "";
    if (!from || !text || seen.has(sid)) return empty;
    if (sid) seen.add(sid);

    // Answer Twilio at once and do the work after, so a slow model never causes a retry.
    void (async () => {
      try {
        const userId = await opts.userForNumber(from);
        if (userId) {
          // First: a reply the agent asked for, such as a LOGIN reply for a site or the fields of a form.
          // Those are read by code and never reach a model. Only after that is an unasked-for secret refused.
          const taken = await opts.intercept?.({ userId, text, ref: { smsSid: sid } });
          if (taken?.consumed) return void (taken.reply && (await opts.send(from, taken.reply)));
          if (LOOKS_SECRET.test(text)) return void (await opts.send(from, "Please do not text passcodes or passwords unless I asked for a login. Delete that message."));
          return void (await opts.send(from, (await opts.converse(userId, text)).slice(0, 1200)));
        }
        if (await opts.hasInvite(from)) {
          const ok = await opts.startSignup(from);
          return void (await opts.send(from, ok ? "Welcome. I am calling you now to set up your account. It takes about a minute." : "I could not place the call just now. Text me again in a minute."));
        }
        await opts.send(from, "This number is not set up for this agent.");
      } catch (e) {
        console.error(`[sms] inbound failed: ${(e as Error).message}`);
      }
    })();
    return empty;
  }

  return { handle };
}
