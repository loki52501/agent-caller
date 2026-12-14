// Paying with a card the user registered through Notte payments. This process never holds a card number.
//
// What the docs and notte-sdk 1.10.35 confirm (details and URLs: docs/notte-payments.md):
// - A Notte payment wallet (Stripe Link) is connected once per Notte account via POST /payments/connect { mode: "test" }.
//   The user opens connection_url to link a (test) card there. Notte never shows the card to us.
// - POST /sessions/{id}/payments { amount, currency, merchant_*, mode } asks the user to approve one spend; the response
//   carries approval_url, a status, and (when ready) the vault_id that holds the card.
// - Card placeholders from notte_core.credentials (1.10.35): the browser swaps them for the real values, like the login
//   placeholders in notte-identity.ts. Whether the swap fires for a payment's vault on this session is NOT documented:
//   fillCard therefore fails closed when a required placeholder is still in the field afterwards.
import { notte } from "../../notte";
import { CARD_FIELD_JS } from "../../trust/credentials/mask";
import { evalRaw, parseEvaluated } from "./page";
import type { DoerCtx } from "./tools";

/** What notte_core.credentials sends in a fill for the card swap (notte-core 1.10.35, base.py). */
export const CARD_PLACEHOLDER = { holder: "John Doe", number: "4242 4242 4242 4242", expiry: "[CardExpirationPlaceholder]", cvv: "[CardCVVPlaceholder]" } as const; // pragma: allowlist secret
export type CardFields = Partial<Record<keyof typeof CARD_PLACEHOLDER, string>>;

export type PaymentState = { id: string; status: string; vault_id?: string | null; approval_url?: string | null; error_code?: string | null };
/** Test seam for the Notte payment calls (raw REST: the SDK client has no payments resource). */
export type PaymentsApi = {
  create(sessionId: string, body: { amount: string; currency: string; merchant_name: string; merchant_url: string; description: string; mode: "test" | "live" }, idempotencyKey: string): Promise<PaymentState>;
  get(paymentId: string): Promise<PaymentState>;
};

const API = () => process.env.NOTTE_API_URL?.replace(/\/$/, "") ?? "https://api.notte.cc";
async function call<T>(method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<T> {
  const key = process.env.NOTTE_API_KEY;
  if (!key) throw new Error("Set NOTTE_API_KEY");
  const r = await fetch(`${API()}${path}`, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`Notte ${method} ${path}: ${r.status}`);
  return (await r.json()) as T;
}
export const restPayments: PaymentsApi = {
  create: (sid, body, idem) => call("POST", `/sessions/${sid}/payments`, body, { "idempotency-key": idem }),
  get: (id) => call("GET", `/payments/${id}`),
};
export const connectWallet = (mode: "test" | "live" = "test") =>
  call<{ id: string; status: string; connection_url?: string | null; connection_phrase?: string | null; expires_at?: string | null }>("POST", "/payments/connect", { mode });
export const walletStatus = () => call<{ id?: string | null; status: string; connection_url?: string | null; connection_phrase?: string | null }>("GET", "/payments/connection");

/** The Notte Link wallet belongs to our whole Notte account, so only this one user may spend from it. */
export const sharedWalletUser = (): string => process.env.SHARED_WALLET_USER ?? "demo";

/** What the user sees on the spend approval: who, how much, where, and that they already approved it by passcode. */
export function paymentDescription(intent: { id: string; payee: string; amountCents: number; currency: string; pageUrl: string }): string {
  const text = `Payment of ${(intent.amountCents / 100).toFixed(2)} ${intent.currency.toUpperCase()} to ${intent.payee}, placed by your personal agent on ${intent.pageUrl} after you approved it with your passcode. Approval ${intent.id}.`;
  return text.length >= 100 ? text.slice(0, 480) : text.padEnd(100, ".");
}

export type FillCardResult = { card_filled: boolean; filled: string[]; reason?: string; approval_url?: string };

const quote = (s: string) => JSON.stringify(s);
/** Reads back only whether each selector still holds exactly its placeholder. No page value is returned. */
const stillPlaceholder = (sel: string, ph: string) => `(() => { const e = document.querySelector(${quote(sel)}); return JSON.stringify(!!e && e.value === ${quote(ph)}); })()`;
/**
 * Is this selector a field the card may go into? The number, expiry and security code go only into an input that is
 * a card field by the same test the page readers use to hide them, so what is typed can never be read back. The
 * holder's name goes only into a name field.
 */
const isCardField = (sel: string, key: string) => `(() => { ${CARD_FIELD_JS} const e = document.querySelector(${quote(sel)}); if (!e || e.tagName !== 'INPUT') return JSON.stringify(false); if (${quote(key)} === 'holder') { const hint = [e.name, e.id, e.placeholder, e.getAttribute('aria-label'), e.getAttribute('autocomplete'), ((e.labels && e.labels[0]) || {}).innerText].join(' '); return JSON.stringify(/name|holder/i.test(hint) && !isCard(e)); } return JSON.stringify(isCard(e)); })()`;

/**
 * Fill card fields with placeholders so Notte swaps in the real values inside the browser. Refuses unless a payment
 * was proposed and approved by the gate (ctx.intent and ctx.approval). Asks Notte for a test-mode spend request for
 * exactly the approved payee and amount, and waits for the user to approve it. Returns field names only.
 */
async function fillFromVault(ctx: DoerCtx, fields: CardFields, holder: string): Promise<FillCardResult> {
  const fail = (reason: string, filled: string[] = []): FillCardResult => ({ card_filled: false, filled, reason });
  const keys = (Object.keys(fields) as (keyof CardFields)[]).filter((k) => fields[k]);
  if (keys.length === 0) return fail("Give at least one field selector (number, holder, expiry, cvv).");
  const s = ctx.sessionId;
  for (const k of keys)
    if (parseEvaluated<boolean>(await evalRaw(s, isCardField(fields[k]!, k))) !== true) return fail(`The ${k} selector is not a ${k === "holder" ? "name" : "card"} field on this page, so nothing was filled. If the card form is inside a payment provider's frame, use hand_off_card.`);
  const filled: string[] = [];
  for (const k of keys) {
    const r = await notte().sessions.execute(s, { type: "fill", selector: fields[k]!, value: k === "holder" ? holder : CARD_PLACEHOLDER[k] });
    if (!r.success) return fail(`Notte could not fill the ${k} field.`, filled);
    filled.push(k);
  }
  for (const k of keys.filter((k) => k === "expiry" || k === "cvv"))
    if (parseEvaluated<boolean>(await evalRaw(s, stillPlaceholder(fields[k]!, CARD_PLACEHOLDER[k]))) === true)
      return fail(`Notte did not swap the ${k} placeholder for this session. Clear it and use hand_off_card instead.`, filled);
  return { card_filled: true, filled };
}

export async function fillCard(
  ctx: DoerCtx, fields: CardFields,
  deps: { api?: PaymentsApi; mode?: "test" | "live"; wait?: (ms: number) => Promise<void>; attempts?: number } = {},
): Promise<FillCardResult> {
  const fail = (reason: string, extra: Partial<FillCardResult> = {}): FillCardResult => ({ card_filled: false, filled: [], reason, ...extra });
  if (!ctx.intent || !ctx.approval || ctx.decision?.state !== "approved")
    return fail("Refused: no approved payment for this page. Fill the non-card fields, call propose_payment, and only after it is approved call fill_card.");
  // The user's own card, saved in their own vault: Notte types it in from placeholders. Seen live on Notte's test
  // checkout: number, expiry and security code are swapped in; the name is not, so it is filled from the vault here.
  // First choice: the card the user added on Notte's payment page (their Link wallet). Then a card saved in their vault.
  const owner = ctx.req.userId === sharedWalletUser();
  const wallet = owner && !deps.api ? await walletStatus().then((w) => w.status, () => "unknown") : owner ? "connected" : "none";
  if (wallet !== "connected") {
    const holder = await ctx.userVault?.cardHolder().catch(() => undefined);
    if (holder) return fillFromVault(ctx, fields, holder);
    return fail(owner
      ? "No card is linked yet: the payment wallet is not connected and no card is saved. Call hand_off_card so the user types their card now, and tell them they can link one for next time by asking for the payment link."
      : "This user has no saved card. Call hand_off_card so they type their own card, and tell them they can save one by asking to add a card.");
  }
  if (!ctx.intent || !ctx.approval || ctx.decision?.state !== "approved")
    return fail("Refused: no approved payment for this page. Fill the non-card fields, call propose_payment, and only after it is approved call fill_card.");
  const keys = (Object.keys(fields) as (keyof CardFields)[]).filter((k) => fields[k]);
  if (keys.length === 0) return fail("Give at least one field selector (number, holder, expiry, cvv).");
  const s = ctx.sessionId;
  for (const k of keys)
    if (parseEvaluated<boolean>(await evalRaw(s, isCardField(fields[k]!, k))) !== true) return fail(`The ${k} selector is not a ${k === "holder" ? "name" : "card"} field on this page, so nothing was filled. If the card form is inside a payment provider's frame, use hand_off_card.`);

  const api = deps.api ?? restPayments;
  const { intent } = ctx;
  if (!ctx.cardPayment) {
    ctx.cardPayment = await api.create(s, {
      // Notte's rules, seen live (422 otherwise): currency is three lowercase letters, description is at least 100 characters.
      amount: (intent.amountCents / 100).toFixed(2), currency: intent.currency.toLowerCase(), merchant_name: intent.payee,
      merchant_url: intent.pageUrl, description: paymentDescription(intent), mode: deps.mode ?? "test",
    }, `${ctx.req.runId}:${intent.id}`);
  }
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; ctx.cardPayment.status !== "ready" && i < (deps.attempts ?? 120); i++) {
    if (["declined", "expired", "failed", "closed"].includes(ctx.cardPayment.status)) return fail(`The card payment ended as ${ctx.cardPayment.status}. Stop and report.`);
    if (i === 0 && ctx.cardPayment.approval_url && !ctx.cardApprovalSent) {
      ctx.cardApprovalSent = true;
      // Never hand the link to the model: opening it would let the model approve the spend itself.
      if (!ctx.sendApprovalLink) return fail("The user must approve the card spend and there is no chat to send them the link. Stop and report needs_user.");
      await ctx.sendApprovalLink(ctx.cardPayment.approval_url);
    }
    await wait(5000);
    ctx.cardPayment = await api.get(ctx.cardPayment.id);
  }
  if (ctx.cardPayment.status !== "ready") return fail(`The user has not approved the card spend (status ${ctx.cardPayment.status}). Stop and report needs_user.`);

  const filled: string[] = [];
  for (const k of keys) {
    const r = await notte().sessions.execute(s, { type: "fill", selector: fields[k]!, value: CARD_PLACEHOLDER[k] });
    if (!r.success) return fail(`Notte could not fill the ${k} field.`, { filled });
    filled.push(k);
  }
  // Expiry and CVV placeholders are not real values: if one is still there, Notte did not swap and the card would be wrong.
  for (const k of keys.filter((k) => k === "expiry" || k === "cvv"))
    if (parseEvaluated<boolean>(await evalRaw(s, stillPlaceholder(fields[k]!, CARD_PLACEHOLDER[k]))) === true)
      return fail(`Notte did not swap the ${k} placeholder for this session. Clear it and stop: use needs_user.`, { filled });
  return { card_filled: true, filled };
}
