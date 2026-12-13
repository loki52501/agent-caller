// Twilio Programmable Voice over plain fetch (no SDK). Verified against Twilio docs on 2026-12-13:
//
// Create a call: POST https://api.twilio.com/2010-04-01/Accounts/{Sid}/Calls.json, form-encoded, HTTP Basic auth
//   (AccountSid:AuthToken). To, From required. Url = TwiML source. StatusCallback + StatusCallbackMethod (default POST).
//   StatusCallbackEvent accepts only initiated|ringing|answered|completed (not busy/no-answer); with none, "completed"
//   is sent, and its CallStatus carries the final outcome. Timeout = seconds to ring, DEFAULT 60 (max 600), so we set 30.
//   Record defaults to false; we send it explicitly. https://www.twilio.com/docs/voice/api/call-resource
// CallStatus values: queued, ringing, in-progress, completed, busy, failed, no-answer, canceled.
// <Gather>: input default dtmf; finishOnKey default "#" (key not submitted); numDigits unlimited by default;
//   timeout default 5 s; action defaults to current URL; method default POST; actionOnEmptyResult default FALSE, so on
//   silence Twilio skips the action and runs the next verb unless set true (we set it, so silence counts as a wrong try).
//   Digits arrive in the action request as `Digits`. https://www.twilio.com/docs/voice/twiml/gather
// X-Twilio-Signature: base64(HMAC-SHA1(authToken, fullUrl + each POST param name+value sorted by name, no delimiters)).
//   Voice callbacks over HTTPS are signed without the port. https://www.twilio.com/docs/usage/security
import { createHmac, timingSafeEqual } from "node:crypto";

export type TwilioConfig = { accountSid: string; authToken: string; from: string };

export async function placeCall(
  cfg: TwilioConfig,
  call: { to: string; twimlUrl: string; statusUrl: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ sid: string }> {
  const body = new URLSearchParams({
    To: call.to, From: cfg.from, Url: call.twimlUrl, Method: "POST",
    StatusCallback: call.statusUrl, StatusCallbackMethod: "POST", StatusCallbackEvent: "completed",
    Timeout: "30", Record: "false",
  });
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Calls.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (!res.ok) throw new Error(`Twilio call create failed: HTTP ${res.status}`);
  const json = (await res.json()) as { sid?: string };
  return { sid: json.sid ?? "" };
}

export function validSignature(authToken: string, url: string, params: Record<string, string>, header: string | null): boolean {
  if (!authToken || !header) return false;
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const expected = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}
