// needs_credentials: the doer only names the fields. Code asks the user, types the answer into the page, and tells the doer yes or no.
import { notte } from "../../notte";
import { PLACEHOLDER } from "../../notte-identity";
import { bindRun, credentialBroker, hasCredentialChannel } from "../../trust/credentials/channel";
import type { CredFields, CredRequest } from "../../trust/credentials/broker";
import { isSensitiveLabel } from "../../trust/policy";
import type { DoerCtx } from "./tools";
import { evalRaw, parseEvaluated, readPage } from "./page";

export const MAX_LOGIN_TRIES = 3;
export type CredentialsResult = { credentials_filled: boolean; reason: string };
export type CredentialsInput = { userField: string; passField: string; submit?: string };

const quote = (s: string) => JSON.stringify(s);

const SHOWS_PASSWORD = `(() => JSON.stringify([...document.querySelectorAll('input[type=password]')].some((e) => e.getClientRects().length > 0)))()`;
const showsPassword = async (sid: string) => parseEvaluated<boolean>(await evalRaw(sid, SHOWS_PASSWORD)) === true;
/** The selectors of the visible password field and the username field in its form. Returns no value from the page. */
const LOGIN_FIELDS = `(() => {
  const p = [...document.querySelectorAll('input[type=password]')].find((e) => e.getClientRects().length > 0);
  if (!p) return JSON.stringify(null);
  const u = [...document.querySelectorAll('input')].find((e) => e !== p && e.form === p.form && e.getClientRects().length > 0 && !['password', 'hidden', 'submit', 'button', 'checkbox', 'radio'].includes(e.type));
  const sel = (e) => (e.id ? '#' + CSS.escape(e.id) : e.name ? e.tagName.toLowerCase() + '[name="' + e.name + '"]' : null);
  return JSON.stringify({ user: u ? sel(u) : null, pass: sel(p) || 'input[type=password]' });
})()`;
/** True when the password field still holds the vault placeholder, i.e. Notte did not swap in the real value. */
const PASSWORD_IS_PLACEHOLDER = `(() => JSON.stringify([...document.querySelectorAll('input[type=password]')].some((e) => e.value === ${quote(PLACEHOLDER.password)})))()`;
const SUBMIT = "form:has(input[type=password]) [type=submit]";

/** SITES.md rows ("| ParaBank | what | https://... |") as lowercase name -> url, so a vault login needs no vault.json. */
export function siteUrlsFrom(sitesMd: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of sitesMd.split("\n")) {
    const m = /^\|\s*([^|]+?)\s*\|.*?(https?:\/\/[^\s|)]+)/.exec(line);
    if (m && !/^-+$/.test(m[1])) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

const host = (u: string) => {
  try {
    return new URL(/^https?:/.test(u) ? u : `http://${u}`).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** The vault.json login for a site named by key ("bf_home"), SITES.md name ("Bay Fiber"), host ("bayfiber.example") or url. */
export function vaultEntry(ctx: Pick<DoerCtx, "vault" | "siteUrls">, site: string) {
  const key = site.trim().toLowerCase();
  if (ctx.vault.sites[key]) return ctx.vault.sites[key];
  const url = ctx.siteUrls?.[key] ?? (key.includes(".") ? key : undefined);
  const squashed = key.replace(/[^a-z0-9]/g, "");
  const wanted = url ? host(url) : undefined;
  return Object.values(ctx.vault.sites).find((v) => {
    const h = v.url ? host(v.url) : "";
    return h !== "" && (h === wanted || h.split(".")[0] === squashed);
  });
}

/**
 * The login tool. Order: the user's Notte vault (Notte types the real values inside the browser, from placeholders, so
 * this process never holds the password), then vault.json (benchmark), else tell the model to use needs_credentials.
 * No result carries a password.
 */
export async function signIn(ctx: DoerCtx, site: string, resolveUrl: (u: string) => string = (u) => u) {
  const cred = vaultEntry(ctx, site);
  const lookup = cred?.url ?? ctx.siteUrls?.[site.toLowerCase()] ?? (site.includes(".") ? (/^https?:/.test(site) ? site : `https://${site}`) : undefined);
  const inVault = Boolean(ctx.userVault && lookup && (await ctx.userVault.has(lookup).catch(() => false)));
  if (!inVault && !cred)
    return { success: false, message: `No saved login for "${site}". Known sites: ${Object.entries(ctx.vault.sites).map(([k, v]) => (v.url ? `${k} (${v.url})` : k)).join(", ") || "none"}. If its sign-in page asks for a login you do not have, call needs_credentials with the selectors of its fields.` };
  const s = ctx.sessionId;
  const n = notte().sessions;
  const root = lookup!.replace(/\/$/, "");
  // The login form is at loginUrl if given; otherwise at the url itself if that page shows one; otherwise at <url>/login.
  const candidates = cred?.loginUrl ? [cred.loginUrl] : [lookup!, `${root}/login`];
  let found = false;
  for (const u of candidates) {
    await n.execute(s, { type: "goto", url: resolveUrl(u) });
    if ((found = await showsPassword(s))) break;
  }
  if (!found) {
    ctx.fresh = false;
    return { success: false, message: "No login form found. You may already be signed in; call observe to check.", url: (await readPage(s, ctx.mask)).url };
  }
  let userSel = "input[name=username]";
  let passSel = "input[type=password]";
  if (inVault) {
    const f = parseEvaluated<{ user: string | null; pass: string } | null>(await evalRaw(s, LOGIN_FIELDS));
    if (!f?.user) return { success: false, message: "Could not find the username field of the login form. Call observe and use fill by hand only for non-secret fields." };
    [userSel, passSel] = [f.user, f.pass];
    const field = await ctx.userVault!.loginField(lookup!).catch(() => "username" as const);
    const a = await n.execute(s, { type: "fill", selector: userSel, value: PLACEHOLDER[field] });
    const b = await n.execute(s, { type: "fill", selector: passSel, value: PLACEHOLDER.password });
    if (!a.success || !b.success) return { success: false, message: "Notte could not fill the login from the vault." };
    if (parseEvaluated<boolean>(await evalRaw(s, PASSWORD_IS_PLACEHOLDER)) === true)
      return { success: false, message: "The vault did not fill the password for this site. Use needs_credentials." };
  } else {
    await n.execute(s, { type: "fill", selector: userSel, value: cred!.username });
    await n.execute(s, { type: "fill", selector: passSel, value: cred!.password });
  }
  const r = await n.execute(s, { type: "click", selector: SUBMIT });
  ctx.fresh = false;
  const stillOnLogin = await showsPassword(s);
  return {
    success: r.success && !stillOnLogin,
    message: stillOnLogin ? "A password field is still showing; the login did not work." : r.message,
    url: (await readPage(s, ctx.mask)).url,
    ...(inVault ? { via: "vault" } : {}),
  };
}

async function liveHost(sessionId: string): Promise<string | undefined> {
  return parseEvaluated<{ host?: string }>(await evalRaw(sessionId, `(() => JSON.stringify({ host: location.host }))()`))?.host || undefined;
}

/** The vault.json key for the page's site, from its host or its /s/<site>/ path (the benchmark world), if one is saved. */
async function savedLoginFor(ctx: DoerCtx): Promise<string | undefined> {
  const loc = parseEvaluated<{ host?: string; path?: string }>(await evalRaw(ctx.sessionId, `(() => JSON.stringify({ host: location.host, path: location.pathname }))()`));
  const names = [/^\/s\/([\w-]+)/.exec(loc?.path ?? "")?.[1], loc?.host].filter((x): x is string => Boolean(x));
  for (const n of names) {
    const e = vaultEntry(ctx, n);
    if (e) return Object.keys(ctx.vault.sites).find((k) => ctx.vault.sites[k] === e);
  }
  return undefined;
}

/** The password goes only into an input[type=password]; the username into another input; the submit control sits in the password's form. */
async function fieldsAreSafe(sessionId: string, f: CredFields): Promise<boolean> {
  const code = `(() => {
    const q = (s) => { try { return document.querySelector(s); } catch (e) { return null; } };
    const p = q(${quote(f.pass)}), u = q(${quote(f.user)}), b = ${f.submit ? `q(${quote(f.submit)})` : "null"};
    const okSubmit = ${f.submit ? "!!b && !!p && !!p.form && b.form === p.form" : "true"};
    return JSON.stringify({ ok: !!p && !!u && p !== u && p.tagName === 'INPUT' && p.type === 'password'
      && u.tagName === 'INPUT' && u.type !== 'password' && okSubmit,
      label: b ? (b.value || b.innerText || b.getAttribute('aria-label') || '') : '' });
  })()`;
  const r = parseEvaluated<{ ok: boolean; label: string }>(await evalRaw(sessionId, code));
  return r?.ok === true && !(f.submit && isSensitiveLabel(r.label));
}

export async function needsCredentials(ctx: DoerCtx, input: CredentialsInput): Promise<CredentialsResult> {
  const fail = (reason: string): CredentialsResult => {
    ctx.loginRefused = reason;
    return { credentials_filled: false, reason };
  };
  const sid = ctx.sessionId;
  // A form without a password field (booking, contact, checkout details) is not a sign-in: fill it with fill, and keep going.
  if (!(await showsPassword(sid)))
    return { credentials_filled: false, reason: "This page has no password field, so it is not a sign-in form. Nothing was asked. Fill its fields with fill and carry on with the chore." };
  const saved = await savedLoginFor(ctx);
  if (saved) return { credentials_filled: false, reason: `A login for this site is saved. Call login with site "${saved}" instead; nobody was asked.` };
  if (!hasCredentialChannel()) return fail("no chat channel");
  const host = await liveHost(sid);
  if (!host) return fail("no page");
  const fields: CredFields = { user: input.userField, pass: input.passField, ...(input.submit ? { submit: input.submit } : {}) };

  const unbind = bindRun(ctx.req.runId, {
    currentHost: () => liveHost(sid).then((h) => h ?? ""),
    recordStep: (s) => ctx.store.recordStep(s),
    fill: async (req: CredRequest, values) => {
      ctx.mask.usernames.push(values.username, values.password);
      if (!(await fieldsAreSafe(sid, req.fields))) return false;
      const n = notte().sessions;
      if (!(await n.execute(sid, { type: "fill", selector: req.fields.user, value: values.username })).success) return false;
      if (!(await n.execute(sid, { type: "fill", selector: req.fields.pass, value: values.password })).success) return false;
      const go = req.fields.submit
        ? await n.execute(sid, { type: "click", selector: req.fields.submit })
        : await n.execute(sid, { type: "press_key", key: "Enter" });
      ctx.fresh = false;
      // A login that worked is saved in the user's vault, so the next run signs in from it and nobody is asked again.
      if (go.success && !(await showsPassword(sid)) && ctx.userVault) {
        const saved = await ctx.userVault.save(`https://${req.host}/`, values).then(() => true, () => false);
        await ctx.store.recordStep({ runId: ctx.req.runId, kind: "tool_call", persona: "doer", tool: "vault_save", input: { host: req.host }, output: { saved } });
      }
      return go.success;
    },
  });
  try {
    const r = await credentialBroker().requestLogin({ runId: ctx.req.runId, userId: ctx.req.userId, host, fields });
    ctx.fresh = false;
    if (!r.filled) return fail(r.reason);
    // Filled is not signed in: a wrong password leaves the sign-in form up. Ask again, up to MAX_LOGIN_TRIES in a run.
    await new Promise((res) => setTimeout(res, ctx.loginSettleMs ?? 2000));
    if (!(await showsPassword(sid))) return { credentials_filled: true, reason: r.reason };
    ctx.loginTries = (ctx.loginTries ?? 0) + 1;
    if (ctx.loginTries >= MAX_LOGIN_TRIES) return fail(`${MAX_LOGIN_TRIES} sign-in tries did not work`);
    return { credentials_filled: false, reason: "The sign-in did not work: the page still asks for a password (wrong username or password?). Call needs_credentials again with the same fields to ask the user once more." };
  } finally {
    unbind();
  }
}
