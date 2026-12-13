// The whole agent as one long-running process:
//   Telegram -> intercepts (logins, approvals) -> the talking model with memory -> the chore runner -> a message back
//   npx tsx --env-file=.env scripts/agent.ts
// Needs the database tunnel (cd db && npm run tunnel).
// CONFIRMER=vapi phones the user through Vapi and takes the passcode on the keypad (needs PUBLIC_BASE_URL -> port 8791).
// CONFIRMER=voice does the same through Twilio (PUBLIC_BASE_URL -> port 8790). CONFIRMER=chat, the default, asks in the chat.
import { converse } from "../agent/converse";
import { createChatConfirm } from "../channels/chat-confirm";
import { createVapiConfirm } from "../channels/vapi-confirm";
import { sendSms, smsConfigFromEnv } from "../channels/sms";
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
  onMessage: (m) => converse({ userId: m.userId, channel: m.channel, text: m.text }, { memory, startChore, status }),
});
const say = (text: string) => telegram.sendToUser(userId, text).catch((e) => console.error(`[agent] could not message the user: ${e.message}`));
const sms = smsConfigFromEnv();
const userPhone = process.env.DEMO_USER_PHONE?.trim();
/** The user always hears how a chore ended: in the chat, by a call back when they approved by phone, and by text if the call fails. */
async function tellResult(text: string) {
  await say(text);
  const called = callBack ? await callBack(text).catch(() => false) : false;
  if (!called && sms && userPhone) {
    const r = await sendSms(sms, userPhone, text);
    if (!r.ok) console.error(`[agent] text message failed: ${r.error}`);
  }
}

let confirmer: Confirmer;
// Set when the user approves by phone: they are told the result by a call back too.
let callBack: ((text: string) => Promise<boolean>) | undefined;
if (process.env.CONFIRMER === "vapi") {
  const vapi = createVapiConfirm({ store, apiKey: env("VAPI_API_KEY"), phoneNumberId: env("VAPI_PHONE_NUMBER_ID"), to: env("DEMO_USER_PHONE"), publicBaseUrl: env("PUBLIC_BASE_URL") });
  await vapi.serve(8791);
  confirmer = vapi.confirmer;
  callBack = vapi.announce;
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

// The task runner. Each chore is its own subagent: one runChore with its own browser session,
// its own doer and gatekeeper, its own trace. The talking model starts them and asks about them;
// it never drives a browser itself.
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL_CHORES || 2);
const active = new Map<string, { instruction: string; startedAt: number }>();

async function startChore(instruction: string) {
  if (active.size >= MAX_PARALLEL) throw new Error(`${active.size} chores are already running. Wait for one to finish, or ask for their status.`);
  const runId = `live-${Date.now()}`;
  active.set(runId, { instruction, startedAt: Date.now() });
  const req = { runId, userId, instruction, workspaceDir, mode: "live" as const };
  await store.startRun(req, { channel: "telegram" });
  void (async () => {
    try {
      const report = await runChore(req, { store, confirmer });
      await store.finishRun(report);
      const paid = report.payment ? ` Receipt ${report.payment.receiptId}: $${(report.payment.amountCents / 100).toFixed(2)} to ${report.payment.payee}.` : "";
      await memory.remember(userId, { kind: "task", key: "current", value: `${instruction}: ${report.status}. ${report.summary}`.slice(0, 400) }).catch(() => {});
      const lead =
        report.status === "done" ? "Your chore is finished." :
        report.status === "refused" ? "I stopped, and nothing was paid." :
        report.status === "needs_user" ? "I need something from you before I can go on." :
        "There was a problem and I stopped.";
      await tellResult(`${lead} ${report.summary.slice(0, 500)}${paid}`);
    } catch (e) {
      console.error(`[agent] run ${runId} crashed: ${(e as Error).message}`);
      await tellResult("There was a problem and the chore stopped. Nothing further was done.");
    } finally {
      active.delete(runId);
    }
  })();
  return { runId };
}

async function status() {
  const running = [...active.values()].map((c) => `"${c.instruction.slice(0, 60)}" has been running for ${Math.round((Date.now() - c.startedAt) / 1000)} seconds`);
  const last = await store.latestRun(userId);
  return running.length ? `Running now: ${running.join("; ")}. Most recent in the records: ${last}` : `Nothing is running. Most recent: ${last}`;
}

console.log(`[agent] listening on Telegram for user ${userId}, workspace ${workspaceDir}, confirmer ${process.env.CONFIRMER || "chat"}, store over ${via}`);
await telegram.run();
