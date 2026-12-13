// Manual test of the phone gate. Needs a public tunnel to port 8790 in PUBLIC_BASE_URL.
//   npx tsx --env-file-if-exists=.env scripts/voice-call.ts
import { MemoryStore } from "@/contracts/fakes";
import { intentHash } from "@/contracts/fakes";
import type { PaymentIntent } from "@/contracts/types";
import { setVoiceDeps } from "@/lib/channels/voice/deps";
import { serveVoiceWebhooks } from "@/lib/channels/voice/server";
import { VoiceConfirmer } from "@/lib/trust/confirmers/voice";

const need = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "DEMO_USER_PHONE", "PUBLIC_BASE_URL", "DEMO_PASSCODE"];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing env vars: ${missing.join(", ")}`);
  process.exit(1);
}
const env = process.env as Record<string, string>;

const store = new MemoryStore();
store.passcodes.set("me", env.DEMO_PASSCODE);
setVoiceDeps({ store });
const server = await serveVoiceWebhooks(8790);

const intent: PaymentIntent = {
  id: "demo-intent", runId: "demo-run", userId: "me", payee: "BayRent", amountCents: 245000, currency: "USD",
  pageUrl: "https://example.test/review", evidence: "Pay $2,450.00 to BayRent", instruction: "pay rent",
  hash: intentHash("BayRent", 245000, "USD", "demo-run"), createdAt: new Date().toISOString(),
};
const confirmer = new VoiceConfirmer({
  store,
  twilio: { accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN, from: env.TWILIO_PHONE_NUMBER },
  to: env.DEMO_USER_PHONE,
  publicBaseUrl: env.PUBLIC_BASE_URL,
});
console.log("calling...");
console.log(JSON.stringify(await confirmer.confirm(intent)));
// The approval settles before Twilio gets its reply; exiting now would 502 the goodbye and the status callback.
await new Promise((r) => setTimeout(r, 8000));
server.close();
process.exit(0);
