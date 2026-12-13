// A tiny fake browser page behind Notte's sessions API. It runs the doer's own evaluate_js code against a small DOM,
// so the readers' masking is tested for real. Supports the selector forms the readers use.
type El = { tag: string; type?: string; id?: string; name?: string; value?: string; placeholder?: string; form?: string; autocomplete?: string };

export const PAGE_USER = "al ice@x.test";
export const PAGE_PASS = "p@ss w0rd: #$%";

export function fakePage(opts: { host?: string; /** Which logins the site accepts; default: any. */ accept?: (user: string, pass: string) => boolean; /** A form with no password field, like a booking form. */ noPassword?: boolean; /** A checkout: an amount, a card number and a cvc (autocomplete only), like a real pay form. */ checkout?: boolean } = {}) {
  const state = {
    host: opts.host ?? "bayrent.example",
    signedInAs: "",
    /** Extra page text, e.g. a careless page that prints the password back. */
    echo: "",
    submits: 0,
    els: [
      { tag: "input", id: "u", name: "username", value: "", placeholder: "Username", form: "f" },
      { tag: "input", type: "password", id: "p", name: "pw", value: "", placeholder: "Password", form: "f" },
      { tag: "input", type: "submit", id: "go", value: "Log In", form: "f" },
      { tag: "input", id: "note", name: "note", value: "hello", placeholder: "Note", form: "g" },
      ...(opts.checkout ? [
        { tag: "input", id: "amount", name: "amount", value: "10.00", placeholder: "Amount", form: "f" },
        { tag: "input", id: "cc", name: "cardnumber", value: "", placeholder: "Card number", form: "f" },
        { tag: "input", id: "sec", name: "f7", value: "", autocomplete: "cc-csc", form: "f" },
      ] : []),
    ].filter((e) => !(opts.noPassword && e.type === "password")) as El[],
  };
  const attr = (e: El, n: string) => (n === "type" ? e.type : n === "id" ? e.id : n === "name" ? e.name : n === "autocomplete" ? e.autocomplete : undefined);
  const test = (e: El, sel: string) => sel.split(",").some((raw) => {
    const m = /^([a-z]*)(#[\w-]+)?((?:\[[^\]]+\]|:not\(\[[^\]]+\]\))*)$/.exec(raw.trim());
    if (!m) return false;
    if (m[1] && m[1] !== e.tag) return false;
    if (m[2] && m[2].slice(1) !== e.id) return false;
    for (const t of m[3].match(/:not\(\[[^\]]+\]\)|\[[^\]]+\]/g) ?? []) {
      const neg = t.startsWith(":not");
      const [k, v] = t.replace(/^:not\(/, "").replace(/\)$/, "").slice(1, -1).split("=");
      const hit = attr(e, k) === (v ?? "").replace(/^"|"$/g, "");
      if (neg ? hit : !hit) return false;
    }
    return true;
  });
  const wrap = (e: El) => Object.assign(e, {
    tagName: e.tag.toUpperCase(), labels: [], innerText: "", checked: false, options: [],
    get type() { return e.type ?? "text"; },
    matches: (s: string) => test(e, s),
    getAttribute: (n: string) => attr(e, n) ?? null,
    getClientRects: () => (e.type === "password" && state.signedInAs ? [] : [1]), closest: () => null,
    get form() { return e.form; },
  });
  const wrapped = state.els.map(wrap);
  const find = (s: string) => wrapped.filter((e) => test(e, s));
  const text = () => `Bayrent sign in\n${state.signedInAs ? `Signed in as ${state.signedInAs}. Balance 12.00` : "Please log in"}${state.echo}`;
  const doc = {
    body: { get innerText() { return text(); } },
    querySelector: (s: string) => find(s)[0] ?? null,
    querySelectorAll: (s: string) => find(s),
  };
  const run = (code: string) => new Function("document", "location", "CSS", `return ${code}`)(doc, { href: `https://${state.host}/login`, host: state.host }, { escape: (s: string) => s });
  const submit = () => { state.submits++; if (opts.accept && !opts.accept(String(wrapped[0].value), String(wrapped[1].value))) return; state.signedInAs = String(wrapped[0].value); };
  const sessions = {
    async execute(_id: string, a: { type: string; selector?: string; value?: string; key?: string; code?: string }) {
      if (a.type === "evaluate_js") return { success: true, data: { markdown: (v => (typeof v === "string" ? v : JSON.stringify(v)))(run(a.code!)) } };
      if (a.type === "fill") { const e = find(a.selector!)[0]; if (!e) return { success: false, message: "no element" }; e.value = a.value; return { success: true, message: "ok" }; }
      if (a.type === "click") { const e = a.selector!.startsWith("form:has") ? wrapped.find((x) => x.id === "go") : find(a.selector!)[0]; if (e?.id === "go") submit(); return { success: !!e, message: "ok" }; }
      if (a.type === "press_key") { submit(); return { success: true, message: "ok" }; }
      return { success: false, message: "unsupported" };
    },
    async observe() {
      return { metadata: { url: `https://${state.host}/login`, title: "Bayrent" },
        space: { interaction_actions: [{ id: "B1", type: "button", text_label: `Signed in as ${state.signedInAs || "nobody"}` }] } };
    },
    async scrape() { return { markdown: text() }; },
  };
  return { state, sessions, field: (id: string) => wrapped.find((e) => e.id === id)!.value };
}
