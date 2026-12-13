// needs_credentials: the doer only names the fields. Code asks the user, types the answer into the page, and tells the doer yes or no.
import { notte } from "../../notte";
import { bindRun, credentialBroker, hasCredentialChannel } from "../../trust/credentials/channel";
import type { CredFields, CredRequest } from "../../trust/credentials/broker";
import { isSensitiveLabel } from "../../trust/policy";
import type { DoerCtx } from "./tools";
import { evalRaw, parseEvaluated } from "./page";

export type CredentialsResult = { credentials_filled: boolean; reason: string };
export type CredentialsInput = { userField: string; passField: string; submit?: string };

const quote = (s: string) => JSON.stringify(s);

async function liveHost(sessionId: string): Promise<string | undefined> {
  return parseEvaluated<{ host?: string }>(await evalRaw(sessionId, `(() => JSON.stringify({ host: location.host }))()`))?.host || undefined;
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
  if (!hasCredentialChannel()) return fail("no chat channel");
  const sid = ctx.sessionId;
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
      return go.success;
    },
  });
  try {
    const r = await credentialBroker().requestLogin({ runId: ctx.req.runId, userId: ctx.req.userId, host, fields });
    ctx.fresh = false;
    return r.filled ? { credentials_filled: true, reason: r.reason } : fail(r.reason);
  } finally {
    unbind();
  }
}
