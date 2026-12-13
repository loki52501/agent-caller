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

export function smsConfigFromEnv(): SmsConfig | undefined {
  const [accountSid, authToken, from] = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER"].map((k) => process.env[k]?.trim());
  return accountSid && authToken && from ? { accountSid, authToken, from } : undefined;
}
