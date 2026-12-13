// What the doer and the gatekeeper may read after a login was typed in by code. The page itself is never touched:
// masking happens in the readers. Passwords and the filled selectors read as dots; the typed username and password are blanked in text.
export const DOTS = "••••";

export type PageMask = {
  /** CSS selectors of the fields code filled for this run. */
  selectors(): string[];
  /** The username and password typed by code, blanked in every string the readers return. Kept in this closure only, for the life of the run. */
  usernames: string[];
};

export const emptyMask = (): PageMask => ({ selectors: () => [], usernames: [] });

/**
 * Page-side `isCard(e)`: a card number, expiry or CVC input, by autocomplete="cc-*" or by a name, id, placeholder or label
 * that says so. The user types the card into the live view themselves; no reader may return what they typed.
 */
export const CARD_FIELD_JS = `const isCard = (e) => {
  if (!e || e.tagName !== 'INPUT') return false;
  const ac = String((e.getAttribute && e.getAttribute('autocomplete')) || '').toLowerCase();
  if (ac.indexOf('cc-') === 0) return true;
  const hint = [e.name, e.id, e.placeholder, e.getAttribute && e.getAttribute('aria-label')].join(' ');
  return /card[\\s_-]?(num|no\\b)|(^|[^a-z])cc([^a-z]|num|exp|cvc|cvv|csc|$)|cvc|cvv|cvn|csc|expir|security[\\s_-]?code|exp[\\s_-]?(date|month|year|mm|yy)/i.test(hint);
};`;

/** JS source that defines `isCard(e)` and `val(e)` for page code: an input's value, or dots for a password, a card field or a filled selector. */
export function valueJs(mask?: PageMask): string {
  const sel = JSON.stringify(["input[type=password]", ...(mask?.selectors() ?? [])]);
  return `${CARD_FIELD_JS}
const __masked = ${sel};
const val = (e) => { const v = e.value; if (v === undefined || v === null || v === '') return v;
  if (e.type === 'password' || isCard(e)) return '${DOTS}';
  for (const s of __masked) { try { if (e.matches(s)) return '${DOTS}'; } catch (x) {} }
  return v; };`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replace every occurrence of a run's usernames in any string inside `v`. */
export function hide<T>(mask: PageMask | undefined, v: T): T {
  const names = (mask?.usernames ?? []).filter(Boolean);
  if (!names.length) return v;
  const re = new RegExp([...names].sort((a, b) => b.length - a.length).map(escapeRe).join("|"), "gi");
  const walk = (x: unknown): unknown =>
    typeof x === "string" ? x.replace(re, DOTS)
      : Array.isArray(x) ? x.map(walk)
      : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
      : x;
  return walk(v) as T;
}
