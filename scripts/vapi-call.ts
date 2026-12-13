// Manual test of the Vapi approval call. Rings DEMO_USER_PHONE, reads out a pretend payment,
// and waits for the passcode on the keypad. Nothing is paid: this only tests the approval.
//   npx tsx --env-file=.env scripts/vapi-call.ts
// Needs PUBLIC_BASE_URL pointing at port 8791 (for example: cloudflared tunnel --url http://localhost:8791).
import { intentHash } from "../contracts/fakes";
import type { PaymentIntent } from "../contracts/types";
import { createVapiConfirm } from "../channels/vapi-confirm";
import { openStore } from "../store/http";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
};
const { store, via } = await openStore();
const vapi = createVapiConfirm({
  store,
  apiKey: env("VAPI_API_KEY"),
  phoneNumberId: env("VAPI_PHONE_NUMBER_ID"),
  to: env("DEMO_USER_PHONE"),
  publicBaseUrl: env("PUBLIC_BASE_URL"),
});
const server = await vapi.serve(8791);
const runId = `call-test-${Date.now()}`;
const intent: PaymentIntent = {
  id: `${runId}-intent`, runId, userId: process.env.AGENT_USER || "demo", payee: "Bay Power and Light", amountCents: 4250, currency: "USD",
  pageUrl: "https://parabank.parasoft.com/parabank/billpay.htm", evidence: "Pay $42.50 to Bay Power & Light", instruction: "approval call test",
  hash: intentHash("Bay Power and Light", 4250, "USD", runId), createdAt: new Date().toISOString(),
};
console.log(`calling now (store over ${via}). Type the passcode on the keypad, then press #.`);
console.log("result:", JSON.stringify(await vapi.confirmer.confirm(intent)));
server.close();
process.exit(0);
