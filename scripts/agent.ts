// The whole agent as one long-running process:
//   Telegram -> intercepts (logins, approvals) -> the talking model with memory -> the chore runner -> a message back
//   npx tsx --env-file=.env scripts/agent.ts
// Needs the database tunnel (cd db && npm run tunnel).
// CONFIRMER=vapi phones the user through Vapi and takes the passcode on the keypad (needs PUBLIC_BASE_URL -> port 8791).
// CONFIRMER=voice does the same through Twilio (PUBLIC_BASE_URL -> port 8790). CONFIRMER=chat, the default, asks in the chat.
import { converse } from "../agent/converse";
import { createTaskQueue } from "../agent/task-queue";
import { createChatConfirm } from "../channels/chat-confirm";
import { createVapiConfirm } from "../channels/vapi-confirm";
import { createVapiInbound } from "../channels/vapi-inbound";
import type { Bill, PgStore } from "../store/pg";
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
// Two workspaces: the demo bank for bills, and the open web for everything else (search, lookups, bookings, sign-ups).
const billWorkspace = process.env.DEMO_WORKSPACE || "demo/parabank";
const webWorkspace = process.env.WEB_WORKSPACE || "demo/web";
const workspaceFor = (instruction: string, isBill: boolean) =>
  isBill || /\bparabank\b|\b(electric|electricity|water|gas|power|utility|rent)\b.*\bbill\b|\bbill pay\b|\bpay (my|the) .*bill\b/i.test(instruction) ? billWorkspace : webWorkspace;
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
  onMessage: (m) => converse({ userId: m.userId, channel: m.channel, text: m.text }, { memory, startChore, addToChore, status }),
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
  // The phone is also a way in: when the user calls the agent's number, they reach the same talking model.
  const inbound = createVapiInbound({
    publicBaseUrl: env("PUBLIC_BASE_URL"),
    userForNumber: (n) => (n.replace(/\D/g, "").endsWith(env("DEMO_USER_PHONE").replace(/\D/g, "").slice(-10)) ? userId : undefined),
    depsFor: () => ({ memory, startChore, addToChore, status }),
    extraTools: { due_bills: { description: "The caller's bills that are due soon.", run: async () => describeBills(await dueBills()) } },
  });
  const vapi = createVapiConfirm({
    store, apiKey: env("VAPI_API_KEY"), phoneNumberId: env("VAPI_PHONE_NUMBER_ID"), to: env("DEMO_USER_PHONE"), publicBaseUrl: env("PUBLIC_BASE_URL"),
    // When the payment is for a known bill, the approval call says when it is due.
    noteFor: (intent) => {
      const bill = queue.list().find((t) => t.id === intent.runId)?.meta?.bill;
      return bill ? `Your ${bill.payee} bill is due on ${spokenDate(bill.dueDate)}.` : undefined;
    },
    extra: inbound.handle,
  });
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
// it never drives a browser itself. Chores beyond the limit wait in the queue, and a request that
// matches one already waiting or running is not started: the user is asked first.
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL_CHORES || 2);
const usd = (cents: number) => "$" + (cents / 100).toFixed(2);

// Bills. Only the Postgres store knows about them; over HTTP (inside a smol machine) the watcher is off.
const billStore = "dueBills" in store ? (store as unknown as PgStore) : undefined;
const dueBills = async () => (billStore ? billStore.dueBills(userId, Number(process.env.BILL_LOOKAHEAD_DAYS || 3)) : []);
const spokenDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const describeBills = (bills: Bill[]) =>
  bills.length ? bills.map((b) => `${b.payee}, ${usd(b.amountCents)}, due ${spokenDate(b.dueDate)}`).join("; ") : "Nothing is due in the next few days.";

const queue = createTaskQueue<{ bill?: Bill }>({
  maxParallel: MAX_PARALLEL,
  newId: () => `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  run: async (task) => {
    const { id: runId, instruction } = task;
    const bill = task.meta?.bill;
    try {
      const req = { runId, userId, instruction, workspaceDir: workspaceFor(instruction, Boolean(bill)), mode: "live" as const };
      await store.startRun(req, { channel: "telegram" });
      const report = await runChore(req, { store, confirmer });
      await store.finishRun(report);
      // A refusal by the user closes the bill. A failure leaves it for a person to look at.
      if (bill && billStore) await billStore.settleBill(bill.id, report.payment ? "paid" : report.status === "refused" ? "declined" : "failed");
      const paid = report.payment ? ` Receipt ${report.payment.receiptId}: ${usd(report.payment.amountCents)} to ${report.payment.payee}.` : "";
      await memory.remember(userId, { kind: "task", key: "current", value: `${instruction}: ${report.status}. ${report.summary}`.slice(0, 400) }).catch(() => {});
      const lead =
        report.status === "done" ? "Your chore is finished." :
        report.status === "refused" ? "I stopped, and nothing was paid." :
        report.status === "needs_user" ? "I need something from you before I can go on." :
        "There was a problem and I stopped.";
      await tellResult(`${lead} ${report.summary.slice(0, 500)}${paid}`);
    } catch (e) {
      console.error(`[agent] run ${runId} crashed: ${(e as Error).message}`);
      if (bill && billStore) await billStore.settleBill(bill.id, "failed").catch(() => {});
      await tellResult("There was a problem and the chore stopped. Nothing further was done.");
    }
  },
});

/** Starts a chore, queues it, or refuses a repeat. The error text is written for the talking model to act on. */
async function startChore(instruction: string, opts: { again?: boolean; bill?: Bill } = {}) {
  const r = queue.submit(instruction, { again: opts.again, meta: { bill: opts.bill } });
  if (r.kind === "duplicate") {
    throw new Error(
      `This looks the same as a chore that is already ${r.of.state === "running" ? "running" : "waiting"}: "${r.of.instruction.slice(0, 120)}". It was not started. Ask the user whether this is the same chore or a second one. Only if they say it is a second one, call start_chore again with again set to true.`,
    );
  }
  if (r.kind === "queued") console.log(`[agent] queued at position ${r.position}: ${instruction.slice(0, 80)}`);
  return { runId: r.task.id };
}

/** An addition to a chore under way is merged in without asking. */
async function addToChore(addition: string) {
  const r = queue.amend(addition);
  if (!r) return { added: "none" as const };
  console.log(`[agent] addition ${r.kind === "merged" ? "merged into a waiting chore" : "queued as a follow-up"}: ${addition.slice(0, 80)}`);
  return { added: r.kind, runId: r.task.id };
}

async function status() {
  const tasks = queue.list();
  const running = tasks.filter((t) => t.state === "running").map((t) => `"${t.instruction.slice(0, 60)}" has been running for ${Math.round((Date.now() - (t.startedAt ?? Date.now())) / 1000)} seconds`);
  const waiting = tasks.filter((t) => t.state === "queued").map((t) => `"${t.instruction.slice(0, 60)}"`);
  const last = await store.latestRun(userId);
  return [running.length ? `Running now: ${running.join("; ")}.` : "Nothing is running.", waiting.length ? `Waiting in the queue: ${waiting.join("; ")}.` : "", `Most recent in the records: ${last}`].filter(Boolean).join(" ");
}

// The bill watcher: when a bill is nearly due, start paying it. Nothing is paid without the approval call,
// which is where the user hears about the bill. A bill is claimed first, so it is never started twice.
async function lookForDueBills() {
  if (!billStore) return;
  for (const bill of await dueBills()) {
    if (!(await billStore.claimBill(bill.id))) continue;
    console.log(`[agent] bill due ${bill.dueDate}: ${bill.payee} ${usd(bill.amountCents)}, starting the chore`);
    await say(`Your ${bill.payee} bill of ${usd(bill.amountCents)} is due on ${spokenDate(bill.dueDate)}. I am getting it ready and will call you to approve the payment.`);
    await startChore(`Pay my ${bill.payee} bill of ${usd(bill.amountCents)}, due ${bill.dueDate}. ${process.env.BILL_INSTRUCTION_HINT ?? ""}`.trim(), { bill }).catch(async (e) => {
      // A match with a chore the user already started: that chore covers this bill.
      console.error(`[agent] bill chore not started: ${e.message.slice(0, 120)}`);
      await billStore.settleBill(bill.id, "open");
    });
  }
}
if (billStore && process.env.BILL_WATCH !== "off") {
  setInterval(() => void lookForDueBills().catch((e) => console.error(`[agent] bill watch failed: ${e.message}`)), Number(process.env.BILL_WATCH_SECONDS || 60) * 1000);
  console.log("[agent] watching for due bills");
}

console.log(`[agent] listening on Telegram for user ${userId}, workspaces ${billWorkspace} and ${webWorkspace}, confirmer ${process.env.CONFIRMER || "chat"}, store over ${via}`);
await telegram.run();
