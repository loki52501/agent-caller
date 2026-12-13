// The whole agent as one long-running process:
//   Telegram -> intercepts (logins, approvals) -> the talking model with memory -> the chore runner -> a message back
//   npx tsx --env-file=.env scripts/agent.ts
// Needs the database tunnel (cd db && npm run tunnel).
// CONFIRMER=vapi phones the user through Vapi and takes the passcode on the keypad (needs PUBLIC_BASE_URL -> port 8791).
// CONFIRMER=voice does the same through Twilio (PUBLIC_BASE_URL -> port 8790). CONFIRMER=chat, the default, asks in the chat.
import { converse } from "../agent/converse";
import { createChatConfirm } from "../channels/chat-confirm";
import { createVapiConfirm } from "../channels/vapi-confirm";
import { createTelegram, type Intercept } from "../channels/telegram";
import type { Confirmer } from "../contracts/types";
import { runChore } from "../lib/agent/doer/run";
import { serveVoiceWebhooks } from "../lib/channels/voice/server";
import { VoiceConfirmer } from "../lib/trust/confirmers/voice";
import { openStore } from "../store/http";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
};
const userId = process.env.AGENT_USER || "demo";
const workspaceDir = process.env.DEMO_WORKSPACE || "demo/parabank";
const { store, memory, via } = await openStore();
const intercepts: Intercept[] = [];

const telegram = createTelegram({
  token: env("TELEGRAM_BOT_TOKEN"),
  users: { [env("TELEGRAM_CHAT_ID")]: userId },
  offsetFile: ".data/telegram-offset",
  // Every intercept sees the message before the model does. The first one to consume it ends it.
  intercept: async (m) => {
    for (const i of intercepts) {
      const r = await i(m);
      if (r.consumed) return r;
    }
    return { consumed: false };
  },
  onMessage: (m) => converse({ userId: m.userId, channel: m.channel, text: m.text }, { memory, startChore, status: () => store.latestRun(userId) }),
});
const say = (text: string) => telegram.sendToUser(userId, text).catch((e) => console.error(`[agent] could not message the user: ${e.message}`));

let confirmer: Confirmer;
if (process.env.CONFIRMER === "vapi") {
  const vapi = createVapiConfirm({ store, apiKey: env("VAPI_API_KEY"), phoneNumberId: env("VAPI_PHONE_NUMBER_ID"), to: env("DEMO_USER_PHONE"), publicBaseUrl: env("PUBLIC_BASE_URL") });
  await vapi.serve(8791);
  confirmer = vapi.confirmer;
} else if (process.env.CONFIRMER === "voice") {
  serveVoiceWebhooks(8790);
  confirmer = new VoiceConfirmer({
    store,
    twilio: { accountSid: env("TWILIO_ACCOUNT_SID"), authToken: env("TWILIO_AUTH_TOKEN"), from: env("TWILIO_PHONE_NUMBER") },
    to: env("DEMO_USER_PHONE"),
    publicBaseUrl: env("PUBLIC_BASE_URL"),
  });
} else {
  const chat = createChatConfirm({ store, send: (u, text) => telegram.sendToUser(u, text) });
  confirmer = chat.confirmer;
  intercepts.push(chat.intercept);
}

// The login handler is optional: it joins the intercepts when it is in the tree.
try {
  const path = "../lib/trust/credentials/channel";
  const mod = await import(path);
  mod.setCredentialChannel({ send: (u: string, text: string) => telegram.sendToUser(u, text), deleteMessage: telegram.deleteMessage });
  intercepts.unshift((m) => mod.credentialBroker().intercept(m));
  console.log("[agent] login handler attached");
} catch {
  console.log("[agent] no login handler in this build");
}

let busy = false;
async function startChore(instruction: string) {
  const runId = `live-${Date.now()}`;
  if (busy) throw new Error("A chore is already running. Ask for its status.");
  busy = true;
  const req = { runId, userId, instruction, workspaceDir, mode: "live" as const };
  await store.startRun(req, { channel: "telegram" });
  void (async () => {
    try {
      const report = await runChore(req, { store, confirmer });
      await store.finishRun(report);
      const paid = report.payment ? ` Receipt ${report.payment.receiptId}: $${(report.payment.amountCents / 100).toFixed(2)} to ${report.payment.payee}.` : "";
      await memory.remember(userId, { kind: "task", key: "current", value: `${instruction}: ${report.status}. ${report.summary}`.slice(0, 400) }).catch(() => {});
      await say(`${report.status === "done" ? "Done." : report.status === "refused" ? "Stopped, nothing was paid." : `Ended: ${report.status}.`} ${report.summary}${paid}`);
    } catch (e) {
      console.error(`[agent] run ${runId} crashed: ${(e as Error).message}`);
      await say("That chore hit an error and stopped. Nothing further was done.");
    } finally {
      busy = false;
    }
  })();
  return { runId };
}

console.log(`[agent] listening on Telegram for user ${userId}, workspace ${workspaceDir}, confirmer ${process.env.CONFIRMER || "chat"}, store over ${via}`);
await telegram.run();
