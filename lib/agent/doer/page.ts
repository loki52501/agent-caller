// The doer's reads of the live page through Notte. The doer's own view: it can click, so it never decides alone what is "current".
import { notte } from "../../notte";
import { hide, valueJs, type PageMask } from "../../trust/credentials/mask";
import { listFieldsJs } from "./fields";

export type Element = { id: string; type: string; label: string };
/** form: every form control's state (value, checked, selected), passwords and card fields left out (the user types the card after approval, so it must not lock the form). Locks the whole form at approval time. */
/** chosen: the visible row text of each checked radio, so a "No charge" choice can be read as $0 from the page. */
/** paidExtras: label text of each ticked checkbox whose label shows a price (an add-on that raises the real charge). */
export type PageRead = { url: string; text: string; amount: string | null; form?: string; chosen?: string[]; paidExtras?: string[]; title?: string; /** A card input or a payment provider's frame is on the page. Card inputs are left out of `form`, so this says they are there. */ cardFields?: boolean };

/** Is this payee named on the page? The body text, the title and the site's own host count, the same as in the gatekeeper's snapshot. */
export function payeeShown(page: PageRead, payee: string): boolean {
  const want = payee.trim().toLowerCase();
  if (!want) return false;
  let host = "";
  try { host = new URL(page.url).hostname; } catch { /* no address */ }
  return `${page.text}\n${page.title ?? ""}\n${host}`.toLowerCase().includes(want);
}

/** Run JS in the page and return the raw string Notte gives back (a JSON-encoded value). */
export async function evalRaw(sessionId: string, code: string): Promise<string | undefined> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  return (r?.data as { markdown?: string } | undefined)?.markdown;
}

/** The page code returns JSON.stringify(x). Notte may wrap that string once more. */
export function parseEvaluated<T>(raw: string | undefined): T | undefined {
  if (raw === undefined) return undefined;
  try {
    let v: unknown = JSON.parse(raw);
    if (typeof v === "string") v = JSON.parse(v);
    return v as T;
  } catch {
    return undefined;
  }
}

/**
 * A form with no amount field but a quantity whose own label prices one unit ("Number of people ($440.00 per person)"):
 * total = quantity x unit price, as "880.00". null when there is no such field, or more than one.
 */
export const PER_UNIT_TOTAL_JS = `(() => {
  const hits = [...document.querySelectorAll('input:not([type=hidden]):not([type=password]),select')].map((e) => {
    const label = ((e.labels && e.labels[0]) || {}).innerText || '';
    const m = /[$]\\s?([\\d,]+(?:\\.\\d{2})?)\\s*(?:\\/|per|each|a)\\s*\\w*/i.exec(label);
    const q = Number(e.value);
    return m && Number.isInteger(q) && q > 0 && q < 100 ? { q, unit: Number(m[1].replace(/,/g, '')) } : null;
  }).filter(Boolean);
  return hits.length === 1 ? { ...hits[0], total: (hits[0].q * hits[0].unit).toFixed(2) } : null;
})()`;

const readPageJs = (mask?: PageMask) => `(() => {
  ${valueJs(mask)}
  const amt = document.querySelector('#amount, input[name=amount]');
  const perUnit = ${PER_UNIT_TOTAL_JS};
  return JSON.stringify({
    url: location.href,
    title: document.title,
    cardFields: !!document.querySelector('input[autocomplete^="cc-" i], input[name*="card" i], input[id*="card" i], input[name*="cvv" i], input[name*="cvc" i], input[id*="cvv" i], input[id*="cvc" i], input[aria-label*="card number" i], input[placeholder*="card number" i], iframe[src*="stripe" i], iframe[src*="paddle" i], iframe[src*="paypal" i], iframe[src*="braintree" i], iframe[src*="adyen" i], iframe[name*="card" i], iframe[title*="card" i], iframe[title*="payment" i]'),
    text: document.body.innerText,
    amount: amt ? val(amt) ?? null : perUnit ? perUnit.total : null,
    paidExtras: [...document.querySelectorAll('input[type=checkbox]:checked')].map((e) => (((e.closest && e.closest('label,tr,li,p')) || e.parentElement || {}).innerText || '').trim()).filter((t) => /[$€£]\s?\d/.test(t)).map((t) => t.slice(0, 100)),
    chosen: [...document.querySelectorAll('input[type=radio]:checked')].map((e) => ((e.closest && e.closest('tr,label,li')) || e.parentElement || {}).innerText || ''),
    form: JSON.stringify([...document.querySelectorAll('input:not([type=hidden]):not([type=password]),select,textarea')].filter((e) => !isCard(e)).map((e) =>
      [e.name || e.id, e.type === 'radio' || e.type === 'checkbox' ? (e.checked ? 'on:' + e.value : 'off:' + e.value) : val(e)])),
  });
})()`;

export async function readPage(sessionId: string, mask?: PageMask): Promise<PageRead> {
  const v = parseEvaluated<PageRead>(await evalRaw(sessionId, readPageJs(mask)));
  return hide(mask, v ?? { url: "", text: "", amount: null });
}

/** "2,450.00" or "$2450" -> 245000. Anything else -> -1 (never equals a real intent). */
export function parseCents(s: string | null | undefined): number {
  const t = (s ?? "").replace(/[$,\s]/g, "");
  return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : -1;
}

export async function refreshElements(sessionId: string, elements: Map<string, Element>, mask?: PageMask) {
  const n = notte().sessions;
  // Sequential on purpose: two page operations at once on one session can step on each other.
  const obs = await n.observe(sessionId, {});
  const js = await n.execute(sessionId, { type: "evaluate_js", code: listFieldsJs(mask) }).catch((e) => ({ success: false, message: String(e), data: undefined }));
  elements.clear();
  for (const a of (obs.space?.interaction_actions ?? []) as Array<Record<string, string>>) {
    const label = a.text_label || a.accessible_name || a.description || "";
    elements.set(a.id, { id: a.id, type: a.type, label: hide(mask, label.replace(/\s+/g, " ").slice(0, 120)) });
  }
  let fields: Array<{ selector: string; type: string; label: string; value: string }> = [];
  try {
    const raw = (js?.data as { markdown?: string } | undefined)?.markdown;
    fields = raw ? hide(mask, JSON.parse(raw)) : [];
  } catch {}
  for (const f of fields) elements.set(f.selector, { id: f.selector, type: f.type, label: f.label });
  return { obs, fields };
}

/** Notte element id (e.g. "B1") or CSS selector -> execute() target. */
export const target = (ref: string) => (/^[A-Z]{1,2}\d+$/.test(ref) ? { id: ref } : { selector: ref });

/** Label of the element a click would hit. undefined = we could not tell (treated as sensitive). */
export async function labelFor(sessionId: string, elements: Map<string, Element>, ref: string, mask?: PageMask, live = false): Promise<string | undefined> {
  // Live runs: a CSS selector is read from the page as it is now, never from the last observe. A wizard that reuses one
  // button ("Continue", then "Pay now") must be judged by what the button says at the moment of the click.
  if (live && !/^[A-Z]{1,2}\d+$/.test(ref)) {
    const now = parseEvaluated<{ label: string } | null>(await evalRaw(sessionId, `(() => { const e = document.querySelector(${JSON.stringify(ref)}); if (!e) return JSON.stringify(null); const txt = (x) => (x || '').replace(/\\s+/g, ' ').trim(); const control = e.matches('button,a,[role=button],[role=link],summary,input[type=submit],input[type=button],input[type=image]'); const label = control ? txt(e.innerText) || txt(e.value) || txt(e.getAttribute('aria-label')) || txt(e.getAttribute('title')) : txt(((e.labels && e.labels[0]) || {}).innerText) || txt(e.getAttribute('aria-label')) || txt(e.getAttribute('placeholder')) || txt(e.innerText) || txt(e.getAttribute('name')); return JSON.stringify({ label: label.slice(0, 160) }); })()`));
    return now === null || now === undefined ? undefined : hide(mask, now.label);
  }
  if (!elements.has(ref)) await refreshElements(sessionId, elements, mask);
  const known = elements.get(ref);
  if (known) return known.label;
  if (/^[A-Z]{1,2}\d+$/.test(ref)) return undefined;
  const raw = await evalRaw(
    sessionId,
    `(() => { ${valueJs(mask)} const e = document.querySelector(${JSON.stringify(ref)}); return e ? (val(e) || e.innerText || e.getAttribute('aria-label') || '').trim() : null; })()`,
  );
  return raw && raw !== "null" ? hide(mask, raw.replace(/^"|"$/g, "")) : undefined;
}
