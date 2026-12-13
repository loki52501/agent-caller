// The one Accounts instance the web app uses: texts through Twilio, and a Notte identity for each new user.
import { sendSms, smsConfigFromEnv } from "../channels/sms";
import { createAccounts, RegistrationFailed, type Accounts } from "./service";

let instance: Accounts | undefined;
export function accounts(): Accounts {
  instance ??= createAccounts({
    sendSms: async (to, text) => {
      const cfg = smsConfigFromEnv();
      if (!cfg) throw new Error("text messages are not set up on this server");
      const r = await sendSms(cfg, to, text);
      if (!r.ok) throw new Error(`the text message could not be sent: ${r.error}`);
    },
    // Each user gets their own browser profile and password vault. If Notte is down the account still exists.
    afterCreate: async (userId) => {
      const { createIdentity } = await import("../lib/notte-identity");
      await createIdentity(userId);
    },
  });
  return instance;
}

/** Turns a failure into what the form should show. Unknown errors never leak details. */
export function asResponse(e: unknown): Response {
  if (e instanceof RegistrationFailed) return Response.json({ error: e.message, code: e.code }, { status: e.code === "invite_invalid" ? 404 : 400 });
  console.error(`[register] ${(e as Error).message}`);
  return Response.json({ error: "Something went wrong on our side. Please try again." }, { status: 500 });
}

// A small in-memory limit on code requests, per invite: three in ten minutes.
const sent = new Map<string, number[]>();
export function allowCode(token: string, now = Date.now()): boolean {
  const recent = (sent.get(token) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= 3) return false;
  sent.set(token, [...recent, now]);
  return true;
}
