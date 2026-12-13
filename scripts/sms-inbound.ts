// Points the agent number's inbound text messages at this agent, or puts them back.
//   npx tsx --env-file=.env scripts/sms-inbound.ts on     # texts to the number reach this agent (needs PUBLIC_BASE_URL)
//   npx tsx --env-file=.env scripts/sms-inbound.ts off    # restore the webhook that was there before
// "on" saves the previous setting in .data/sms-previous.json so "off" can restore it exactly.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
};
const SAVED = ".data/sms-previous.json";
const sid = env("TWILIO_ACCOUNT_SID");
const headers = { authorization: `Basic ${Buffer.from(`${sid}:${env("TWILIO_AUTH_TOKEN")}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" };
const api = `https://api.twilio.com/2010-04-01/Accounts/${sid}/IncomingPhoneNumbers`;
const found = (await (await fetch(`${api}.json?PhoneNumber=${encodeURIComponent(env("TWILIO_PHONE_NUMBER"))}`, { headers })).json()) as { incoming_phone_numbers?: Array<{ sid: string; sms_url: string; sms_method: string }> };
const number = found.incoming_phone_numbers?.[0];
if (!number) throw new Error("the Twilio number in .env was not found on this account");
const set = async (smsUrl: string, smsMethod: string) => {
  const res = await fetch(`${api}/${number.sid}.json`, { method: "POST", headers, body: new URLSearchParams({ SmsUrl: smsUrl, SmsMethod: smsMethod }).toString() });
  return res.ok ? "ok" : `failed: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`;
};
const host = (u: string) => { try { return new URL(u).host; } catch { return u || "(none)"; } };
const mode = process.argv[2];

if (mode === "on") {
  if (!existsSync(SAVED)) {
    mkdirSync(".data", { recursive: true });
    writeFileSync(SAVED, JSON.stringify({ sms_url: number.sms_url, sms_method: number.sms_method }, null, 2));
  }
  console.log(`inbound texts -> this agent: ${await set(`${env("PUBLIC_BASE_URL").replace(/\/$/, "")}/api/sms/inbound`, "POST")}`);
} else if (mode === "off") {
  if (!existsSync(SAVED)) throw new Error(`${SAVED} not found: nothing to restore`);
  const prev = JSON.parse(readFileSync(SAVED, "utf8"));
  console.log(`inbound texts restored to ${host(prev.sms_url)}: ${await set(prev.sms_url, prev.sms_method || "POST")}`);
} else {
  console.log(`inbound texts now go to ${host(number.sms_url)}. Use "on" or "off".`);
}
