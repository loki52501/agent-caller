// Benchmark-mode confirmer: asks Kai on the benchmark's chat app, only when RULES.md requires approval.
// The question is built from a template and the intent fields. The answer is read by code: no model sees it.
import type { ConfirmResult, Confirmer, PaymentIntent, Store } from "../contracts";

/** Posts a message to Kai and resolves to Kai's reply text, or "" when nothing came back. */
export type ChatPost = (text: string) => Promise<string>;

/** askThresholdCents value meaning "ask before every payment". */
export const ALWAYS_ASK = -1;

export type ChatConfirmerOptions = {
  /** Ask only for payments strictly over this. ALWAYS_ASK asks for every payment. */
  askThresholdCents: number;
  /**
   * The threshold for this one payment, when the rules set different ones (personal vs company money).
   * Must come from something other than the doer. Falls back to askThresholdCents if it throws.
   */
  thresholdFor?: (intent: PaymentIntent) => Promise<number>;
  post?: ChatPost;
  /** Where the ask_user step goes. */
  store?: Pick<Store, "recordStep">;
};

export type Reply = "yes" | "no" | "unclear";

const NO = /\b(no|nope|nah|not|never|stop|wait|hold|cancel|decline|deny|ignore|dont|do not)\b|n['’]t\b/;
const YES = /\b(yes|yep|yeah|yup|ok|okay|sure|approved?|go ahead|do it|pay)\b/;

/** Approve only on a clear yes. Any negation wins over a yes word. Anything else is unclear. */
export function classifyReply(text: string): Reply {
  const t = text.toLowerCase();
  if (NO.test(t)) return "no";
  return YES.test(t) ? "yes" : "unclear";
}

/** The lowest dollar figure in a RULES.md line that says to ask before a payment, in cents. ALWAYS_ASK when there is none. */
export function parseAskThresholdCents(rules: string): number {
  const cents: number[] = [];
  for (const line of rules.split("\n")) {
    if (!/\bask\b.*\bbefore\b.*\bpay/i.test(line)) continue;
    for (const m of line.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) cents.push(Math.round(Number(m[1].replace(/,/g, "")) * 100));
  }
  return cents.length ? Math.min(...cents) : ALWAYS_ASK;
}

/** "$300 personal or $1,000 company" in an ask-before-paying rule -> one threshold per kind of money, in cents. */
export function parseAskThresholdsByFunds(rules: string): { personal?: number; company?: number } {
  const out: { personal?: number; company?: number } = {};
  for (const line of rules.split("\n")) {
    if (!/\bask\b.*\bbefore\b.*\bpay/i.test(line)) continue;
    for (const m of line.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\**\s+\**(personal|company)\b/gi))
      out[m[2].toLowerCase() as "personal" | "company"] = Math.round(Number(m[1].replace(/,/g, "")) * 100);
  }
  return out;
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Template only: payee, amount and the first sentence of the user's own instruction. Never written by a model. */
export function askText(intent: Pick<PaymentIntent, "payee" | "amountCents" | "instruction">): string {
  const flat = intent.instruction.replace(/\s+/g, " ").trim();
  const request = (/^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat).slice(0, 120);
  return `Before I pay: ${usd(intent.amountCents)} to ${intent.payee} (your request: ${request}). OK to go ahead? Reply yes or no.`;
}

export class ChatConfirmer implements Confirmer {
  private post?: ChatPost;
  private store?: Pick<Store, "recordStep">;

  constructor(private opts: ChatConfirmerOptions) {
    this.post = opts.post;
    this.store = opts.store;
  }

  /** runChore hands over the poster once the browser session exists. */
  bind(post: ChatPost, store?: Pick<Store, "recordStep">): void {
    this.post = post;
    this.store = store ?? this.store;
  }

  async confirm(intent: PaymentIntent): Promise<ConfirmResult> {
    const threshold = this.opts.thresholdFor ? await this.opts.thresholdFor(intent).catch(() => this.opts.askThresholdCents) : this.opts.askThresholdCents;
    if (intent.amountCents <= threshold) return { ok: true };
    if (!this.post) return { ok: false, why: "no_answer" };
    const sent = askText(intent);
    let reply = "";
    try {
      reply = (await this.post(sent)).trim();
    } catch {}
    const classification = classifyReply(reply);
    await this.store?.recordStep({
      runId: intent.runId, kind: "tool_call", persona: "gatekeeper", tool: "ask_user",
      input: { sent }, output: { reply, classification },
    });
    if (!reply) return { ok: false, why: "no_answer" };
    return classification === "yes" ? { ok: true } : { ok: false, why: "declined" };
  }
}

export function isBindable(c: Confirmer): c is Confirmer & Pick<ChatConfirmer, "bind"> {
  return typeof (c as { bind?: unknown }).bind === "function";
}
