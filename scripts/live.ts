// One live chore on the shared database: PgStore, the seeded user, and a real confirmer.
//   npx tsx --env-file=.env scripts/live.ts --workspace <dir> --instruction-file <file> [--user demo] [--confirmer voice|approve|decline]
// voice: phones DEMO_USER_PHONE through Twilio and waits for the keypad passcode (needs PUBLIC_BASE_URL -> port 8790).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { FakeConfirmer } from "../contracts/fakes";
import type { Confirmer } from "../contracts/types";
import { runChore } from "../lib/agent/doer/run";
import { serveVoiceWebhooks } from "../lib/channels/voice/server";
import { VoiceConfirmer } from "../lib/trust/confirmers/voice";
import { PgStore } from "../store/pg";

const { values } = parseArgs({
  options: {
    workspace: { type: "string" }, "instruction-file": { type: "string" },
    user: { type: "string", default: "demo" }, confirmer: { type: "string", default: "voice" },
  },
});
if (!values.workspace || !values["instruction-file"]) {
  console.error("usage: scripts/live.ts --workspace <dir> --instruction-file <file> [--user demo] [--confirmer voice|approve|decline]");
  process.exit(2);
}

const store = new PgStore();
let confirmer: Confirmer;
if (values.confirmer === "voice") {
  const need = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "DEMO_USER_PHONE", "PUBLIC_BASE_URL"].filter((k) => !process.env[k]);
  if (need.length) { console.error(`missing in .env: ${need.join(", ")}`); process.exit(2); }
  serveVoiceWebhooks(8790);
  confirmer = new VoiceConfirmer({
    store,
    twilio: { accountSid: process.env.TWILIO_ACCOUNT_SID!, authToken: process.env.TWILIO_AUTH_TOKEN!, from: process.env.TWILIO_PHONE_NUMBER! },
    to: process.env.DEMO_USER_PHONE!,
    publicBaseUrl: process.env.PUBLIC_BASE_URL!,
  });
} else {
  confirmer = new FakeConfirmer(values.confirmer === "approve" ? { ok: true } : { ok: false, why: "declined" });
}

const req = {
  runId: `live-${Date.now()}`, userId: values.user!, mode: "live" as const,
  instruction: readFileSync(values["instruction-file"], "utf8").trim(), workspaceDir: values.workspace,
};
await store.startRun(req, { channel: "cli" });
const report = await runChore(req, { store, confirmer });
await store.finishRun(report);
console.log("\n== Report\n" + JSON.stringify(report, null, 2));
console.log(`\nrun id: ${req.runId} (rows in runs, steps, payment_intents, approvals, payments)`);
await store.close();
process.exit(0);
