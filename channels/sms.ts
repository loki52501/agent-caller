// Outbound text messages through Twilio. Twilio is used for messages only; calls go through Vapi.
// Inbound texts are not handled here: the number's SMS webhook currently points at Vapi, and
// pointing it at this agent is the account owner's decision.
export type SmsConfig = { accountSid: string; authToken: string; from: string; fetch?: typeof fetch };

export async function sendSms(cfg: SmsConfig, to: string, text: string): Promise<{ ok: boolean; sid?: string; error?: string }> {
  const res = await (cfg.fetch ?? fetch)(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ From: cfg.from, To: to, Body: text.slice(0, 1500) }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as { sid?: string; message?: string; code?: number };
  return res.ok ? { ok: true, sid: body.sid } : { ok: false, error: `${body.code ?? res.status} ${body.message ?? ""}`.trim() };
}

/**
 * Sends a text and waits a few seconds to see whether the carrier took it. Twilio accepts a message first and
 * reports a block later (30034: a US number not registered for business texting), so "accepted" is not "delivered".
 */
export async function sendSmsChecked(cfg: SmsConfig, to: string, text: string, waitMs = 4000): Promise<{ ok: boolean; sid?: string; error?: string }> {
  const sent = await sendSms(cfg, to, text);
  if (!sent.ok || !sent.sid) return sent;
  await new Promise((r) => setTimeout(r, waitMs));
  const res = await (cfg.fetch ?? fetch)(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages/${sent.sid}.json`, {
    headers: { authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}` },
  }).catch(() => undefined);
  const m = (await res?.json().catch(() => ({}))) as { status?: string; error_code?: number | null } | undefined;
  if (m?.status === "undelivered" || m?.status === "failed") return { ok: false, sid: sent.sid, error: `${m.status} ${m.error_code ?? ""}`.trim() };
  return sent;
}

/** Blanks the body of a stored message, so a login reply does not sit in Twilio's logs. Best effort. */
export async function redactSms(cfg: SmsConfig, messageSid: string): Promise<boolean> {
  if (!/^(SM|MM)[0-9a-f]{32}$/i.test(messageSid)) return false;
  const res = await (cfg.fetch ?? fetch)(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages/${messageSid}.json`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ Body: "" }).toString(),
  }).catch(() => undefined);
  return Boolean(res?.ok);
}

export function smsConfigFromEnv(): SmsConfig | undefined {
  const [accountSid, authToken, from] = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER"].map((k) => process.env[k]?.trim());
  return accountSid && authToken && from ? { accountSid, authToken, from } : undefined;
}
