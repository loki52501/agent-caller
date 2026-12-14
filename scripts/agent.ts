// The whole agent as one long-running process, for every registered user:
//   Telegram or a phone call -> intercepts (logins, approvals) -> the talking model with memory
//   -> the task queue -> a chore (doer and gatekeeper in a browser) -> the result, by message and by call back
//   npx tsx --env-file=.env scripts/agent.ts
// Needs the database tunnel (cd db && npm run tunnel).
// CONFIRMER=vapi phones the user through Vapi and takes the passcode on the keypad (needs PUBLIC_BASE_URL -> port 8791).
// CONFIRMER=voice does the same through Twilio (PUBLIC_BASE_URL -> port 8790). CONFIRMER=chat, the default, asks in the chat.
import { createAccounts } from "../accounts/service";
import { converse } from "../agent/converse";
import { createTaskQueue } from "../agent/task-queue";
import { createChatConfirm } from "../channels/chat-confirm";
import { redactSms, sendSms, sendSmsChecked, smsConfigFromEnv } from "../channels/sms";
import { createTelegram, type Intercept } from "../channels/telegram";
import { createUserChannel, setUserChannel } from "../channels/user-channel";
import { createVapiConfirm } from "../channels/vapi-confirm";
import { createVapiInbound } from "../channels/vapi-inbound";
import { createVapiSignup } from "../channels/vapi-signup";
import { createSmsInbound } from "../channels/sms-inbound";
import type { Confirmer, ConverseDeps, PaymentIntent } from "../contracts/types";
import { PAID_UNVERIFIED, runChore } from "../lib/agent/doer/run";
import { runLookupHelpers, type DoerCtx } from "../lib/agent/doer/tools";
import { emptyMask } from "../lib/trust/credentials/mask";
import { stopSession } from "../lib/notte";
import { connectWallet, sharedWalletUser, walletStatus } from "../lib/agent/doer/card";
import { createLinks } from "../agent/link";
import { serveVoiceWebhooks } from "../lib/channels/voice/server";
import { VoiceConfirmer } from "../lib/trust/confirmers/voice";
import { openStore } from "../store/http";
import type { Bill, PgStore } from "../store/pg";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
};
const { store, memory, via } = await openStore();
const sms = smsConfigFromEnv();
const usd = (cents: number) => "$" + (cents / 100).toFixed(2);
const spokenDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

// Who is who. Accounts come from registration (identities in the database). The owner's chat and
// phone from .env are also accepted for the seeded demo user, so the first user needs no sign-up.
const accounts = process.env.SMOL_DATABASE_URL
  ? createAccounts({
      sendSms: async (to, text) => void (sms && (await sendSms(sms, to, text))),
      // Every new user gets their own browser profile and password vault in Notte, however they signed up.
      // Without this a user registered by phone had neither, so nothing could be saved for them.
      afterCreate: async (userId) => {
        const { createIdentity } = await import("../lib/notte-identity");
        const id = await createIdentity(userId);
        console.log(`[agent] Notte identity for ${userId}: profile ${id.profileId ? "yes" : "no"}, vault ${id.vaultId ? "yes" : "no"}`);
      },
    })
  : undefined;
const owner = { userId: process.env.AGENT_USER || "demo", chat: process.env.TELEGRAM_CHAT_ID?.trim(), phone: process.env.DEMO_USER_PHONE?.trim() };
const last10 = (n: string) => n.replace(/\D/g, "").slice(-10);
const userForChat = async (chatId: string) => (chatId === owner.chat ? owner.userId : await accounts?.userFor("telegram", chatId).catch(() => undefined));
const userForPhone = async (n: string) => (owner.phone && last10(n) === last10(owner.phone) ? owner.userId : await accounts?.userFor("voice", n).catch(() => undefined));
const contactOf = async (userId: string) => {
  const c = (await accounts?.contactOf(userId).catch(() => undefined)) ?? { name: "" };
  return userId === owner.userId ? { name: c.name, phone: c.phone ?? owner.phone, telegramChatId: c.telegramChatId ?? owner.chat } : c;
};

// Two workspaces: the demo bank for bills, and the open web for everything else (search, lookups, bookings, sign-ups).
const billWorkspace = process.env.DEMO_WORKSPACE || "demo/parabank";
const webWorkspace = process.env.WEB_WORKSPACE || "demo/web";
const workspaceFor = (instruction: string, isBill: boolean) =>
  isBill || /\bparabank\b|\b(electric|electricity|water|gas|power|utility|rent)\b.*\bbill\b|\bbill pay\b|\bpay (my|the) .*bill\b/i.test(instruction) ? billWorkspace : webWorkspace;

// Only this long-running process keeps a finished chore's browser open; one-off scripts close it at once.
process.env.KEEP_BROWSER_SECONDS ??= "240";

const intercepts: Intercept[] = [];

// Where each user last spoke to the agent. A chore answers on the channel it was asked on: one started in the chat
// reports, asks and takes approval in the chat and never rings the phone; one started on a call calls back, and the
// chat is used only for what a call cannot carry (a link, a picture, a form).
type Origin = "telegram" | "voice" | "sms";
const lastChannel = new Map<string, Origin>();
/** A real message from the user on some channel: where they are, and a fresh start for automatic retries. */
const heardFrom = (userId: string, origin: Origin) => {
  lastChannel.set(userId, origin);
  autoTries.delete(userId);
};
// Chores the agent restarted by itself since the user last spoke. Counted per user, with no time window to outlast.
const autoTries = new Map<string, number>();
// Runs the user told the agent to stop. A stopped run is never retried and never restarts itself.
const cancelled = new Set<string>();
const aborters = new Map<string, AbortController>();

// A Telegram chat nobody owns yet. The person sends their mobile number, the agent calls that number,
// and the call reads out a short code to type back into the chat. Only the person holding the phone
// hears the code, so a chat can never attach itself to someone else's account.
const randomCode = () => String(Math.floor(1000 + Math.random() * 9000));
const spokenCode = (c: string) => c.split("").join(", ");
const pendingChats = new Map<string, { phone: string; code: string; at: number }>();
const pendingFor = (phone: string) => [...pendingChats.values()].find((p) => last10(p.phone) === last10(phone) && Date.now() - p.at < 20 * 60_000);
let startSignupCall: ((phone: string) => Promise<boolean>) | undefined;

async function unknownChat(chatId: string, text: string): Promise<string> {
  const agentNumber = process.env.TWILIO_PHONE_NUMBER?.trim();
  const waiting = pendingChats.get(chatId);
  if (waiting && text.replace(/\D/g, "") === waiting.code) {
    const userId = await userForPhone(waiting.phone);
    if (!userId) return "That number has no account yet. Finish the sign-up call first, then send the code again.";
    await accounts?.linkTelegramTo(userId, chatId);
    pendingChats.delete(chatId);
    const { name } = await contactOf(userId);
    return `Hi ${name.split(" ")[0] || "there"}, this chat is connected. Tell me what you need, for example: pay my electricity bill.`;
  }
  const phone = /^\+?[\d\s().-]{10,18}$/.test(text.trim()) ? text.replace(/[^\d+]/g, "") : undefined;
  if (!phone) {
    return `Hi, I am a personal agent. I do not know this chat yet. Send me your mobile number with the country code, like +14155550123, and I will call it to register you or to connect this chat to your account.${agentNumber ? ` You can also call or text me at ${agentNumber}.` : ""}`;
  }
  const normal = phone.startsWith("+") ? phone : `+${phone.length === 10 ? "1" : ""}${phone}`;
  const code = randomCode();
  pendingChats.set(chatId, { phone: normal, code, at: Date.now() });
  const existing = await userForPhone(normal);
  if (existing) {
    const called = callBack ? await callBack(`This is your personal agent. Someone asked to connect a Telegram chat to your account. If that was you, type this code in the chat: ${spokenCode(code)}. Again: ${spokenCode(code)}. If it was not you, ignore this call.`, existing).catch(() => false) : false;
    return called ? "That number already has an account. I am calling it now with a 4-digit code. Type the code here to connect this chat." : "I could not place the call just now. Send your number again in a minute.";
  }
  const started = startSignupCall ? await startSignupCall(normal).catch(() => false) : false;
  return started
    ? "I am calling that number now to set up your account. It takes about a minute. At the end I will read out a 4-digit code. Type it here to connect this chat."
    : `I cannot register by chat right now.${agentNumber ? ` Call or text me at ${agentNumber} to register.` : ""}`;
}
const telegram = createTelegram({
  token: env("TELEGRAM_BOT_TOKEN"),
  userFor: userForChat,
  chatFor: async (userId) => (await contactOf(userId)).telegramChatId,
  onUnknown: (chatId, text) => unknownChat(chatId, text),
  // A new user's first message is "/start <code>" from the link the registration page gave them.
  onStart: async (code, chatId) => {
    const userId = await accounts?.linkTelegram(code, chatId);
    if (!userId) return "That link has expired or was already used. Open your registration page again for a new one.";
    const { name } = await contactOf(userId);
    return `Hi ${name.split(" ")[0] || "there"}, your chat is connected. Tell me what you need, for example: pay my electricity bill.`;
  },
  offsetFile: ".data/telegram-offset",
  // Every intercept sees the message before the model does. The first one to consume it ends it.
  intercept: async (m) => {
    for (const i of intercepts) {
      const r = await i(m);
      if (r.consumed) return r;
    }
    return { consumed: false };
  },
  onMessage: (m) => (heardFrom(m.userId, "telegram"), converse({ userId: m.userId, channel: m.channel, text: m.text }, depsFor(m.userId))),
});
const say = (userId: string, text: string) => telegram.sendToUser(userId, text).catch((e) => console.error(`[agent] could not message ${userId}: ${e.message}`));

// How a payment is approved. Set up once; each approval goes to the phone or chat of the user it belongs to.
let confirmer: Confirmer;
// Approval by passcode in the chat. Always available, so a chore started from Telegram never has to ring the phone.
const chatConfirm = createChatConfirm({ store, send: (u, text) => telegram.sendToUser(u, text) });
intercepts.push(chatConfirm.intercept);
// When approval is by phone, the user is told the result by a call back too.
let callBack: ((text: string, userId: string) => Promise<boolean>) | undefined;
// A call back that is a conversation: the user can answer it and the talking agent acts on the answer.
let callAgent: ((userId: string, opening: string) => Promise<boolean>) | undefined;
if (process.env.CONFIRMER === "vapi") {
  // Sign-up with no web page: an invited number calls or texts, and the agent calls back to set the account up.
  const signup = accounts
    ? createVapiSignup({
        accounts,
        apiKey: env("VAPI_API_KEY"),
        phoneNumberId: env("VAPI_PHONE_NUMBER_ID"),
        publicBaseUrl: env("PUBLIC_BASE_URL"),
        // Anyone may register by calling or texting, unless OPEN_SIGNUP=off, which limits it to invited numbers.
        openSignup: process.env.OPEN_SIGNUP !== "off",
        // When the sign-up was started from a Telegram chat, the call ends by reading out the code for that chat.
        closingFor: (phone) => {
          const p = pendingFor(phone);
          return p ? `To connect your Telegram chat, type this code there: ${spokenCode(p.code)}. Again: ${spokenCode(p.code)}.` : undefined;
        },
        onRegistered: async ({ phone, name, telegramCode }) => {
          const bot = process.env.TELEGRAM_BOT_USERNAME?.trim();
          if (sms) await sendSms(sms, phone, `Welcome ${name.split(" ")[0]}. Your agent account is ready. Call or text this number any time.${bot ? ` To use Telegram too, open https://t.me/${bot}?start=${telegramCode}` : ""} I will never ask for your passcode by text.`);
        },
      })
    : undefined;
  startSignupCall = signup ? (phone) => signup.startFor(phone) : undefined;
  // Texts in: a registered number reaches the talking model, an invited number gets the sign-up call.
  const smsPath = "/api/sms/inbound";
  const smsIn = sms && accounts
    ? createSmsInbound({
        authToken: env("TWILIO_AUTH_TOKEN"),
        publicUrl: `${env("PUBLIC_BASE_URL").replace(/\/$/, "")}${smsPath}`,
        userForNumber: userForPhone,
        hasInvite: async (n) => signup!.openSignup || (await accounts.hasInviteFor(n).catch(() => false)),
        startSignup: (n) => signup!.startFor(n),
        // Every intercept, the same ones Telegram uses: a LOGIN reply, a form reply, an approval.
        intercept: async (m) => {
          for (const i of intercepts) {
            const r = await i(m as Parameters<Intercept>[0]);
            if (r.consumed) return r;
          }
          return { consumed: false };
        },
        converse: (userId, text) => (heardFrom(userId, "sms"), converse({ userId, channel: "sms", text }, depsFor(userId))),
        send: async (to, text) => void (await sendSms(sms, to, text)),
      })
    : undefined;
  // The phone is also a way in: calling the agent's number reaches the same talking model.
  const inbound = createVapiInbound({
    publicBaseUrl: env("PUBLIC_BASE_URL"),
    // Only a real inbound call marks the user as on the phone. A call back and a saved transcript do not.
    userForNumber: async (n) => {
      const u = await userForPhone(n);
      if (u) heardFrom(u, "voice");
      return u;
    },
    nameOf: async (userId) => (await contactOf(userId)).name,
    unknownCaller: async (n) => signup?.offerFor(n),
    depsFor: (userId) => depsFor(userId),
    extraTools: { due_bills: { description: "The caller's bills that are due soon.", run: async (userId) => describeBills(await dueBills(userId)) } },
  });
  const vapi = createVapiConfirm({
    store,
    apiKey: env("VAPI_API_KEY"),
    phoneNumberId: env("VAPI_PHONE_NUMBER_ID"),
    to: async (userId) => (await contactOf(userId)).phone,
    publicBaseUrl: env("PUBLIC_BASE_URL"),
    // When the payment is for a known bill, the approval call says when it is due.
    noteFor: (intent) => {
      const bill = billOfRun(intent);
      return bill ? `Your ${bill.payee} bill is due on ${spokenDate(bill.dueDate)}.` : undefined;
    },
    extra: async (path, query, body, headers) => {
      if (path === smsPath && smsIn) return smsIn.handle(body as Record<string, string>, (headers["x-twilio-signature"] as string | undefined) ?? null);
      return (await inbound.handle(path, query, body)) ?? (await signup?.handle(path, query, body));
    },
  });
  await vapi.serve(8791);
  confirmer = vapi.confirmer;
  callBack = vapi.announce;
  // A call back the user can answer: the same talking agent as on an inbound call, with its tools, opening with
  // what it has to say. Used for results and for questions, so "option two" on the phone carries the chore on.
  callAgent = async (userId, opening) => {
    const to = (await contactOf(userId)).phone;
    if (!to) return false;
    const assistant = await inbound.assistantFor(userId);
    const res = await fetch("https://api.vapi.ai/call", {
      method: "POST",
      headers: { authorization: `Bearer ${env("VAPI_API_KEY")}`, "content-type": "application/json" },
      body: JSON.stringify({ phoneNumberId: env("VAPI_PHONE_NUMBER_ID"), customer: { number: to }, assistant: { ...assistant, firstMessage: opening.replace(/https?:\/\/\S+/g, "a link I sent to your chat").replace(/\s+/g, " ").slice(0, 700) } }),
    }).catch(() => undefined);
    if (!res?.ok) console.error(`[agent] could not place the call back: HTTP ${res?.status ?? "no answer"}`);
    return Boolean(res?.ok);
  };
} else if (process.env.CONFIRMER === "voice") {
  serveVoiceWebhooks(8790);
  const twilio = { accountSid: env("TWILIO_ACCOUNT_SID"), authToken: env("TWILIO_AUTH_TOKEN"), from: env("TWILIO_PHONE_NUMBER") };
  confirmer = {
    confirm: async (intent) => {
      const to = (await contactOf(intent.userId)).phone;
      if (!to) return { ok: false, why: "no_answer" };
      return new VoiceConfirmer({ store, twilio, to, publicBaseUrl: env("PUBLIC_BASE_URL") }).confirm(intent);
    },
  };
} else {
  confirmer = chatConfirm.confirmer;
}

// How a running chore reaches its user: a message, a picture such as a browser screenshot, or a form to fill in.
// Messages go to Telegram when the user has a chat, and by text to their phone otherwise. Pictures need Telegram.
const reach = createUserChannel({
  sendText: async (userId, text) => {
    const c = await contactOf(userId);
    if (c.telegramChatId) return telegram.sendToUser(userId, text).then(() => true, () => false);
    // Texts from this number are blocked by US carriers (Twilio 30034) until it is registered, so forms, logins and
    // links go by Telegram only. SMS_OUTBOUND=on turns texts back on.
    if (process.env.SMS_OUTBOUND !== "on") return false;
    if (c.phone && sms) {
      const r = await sendSmsChecked(sms, c.phone, text);
      if (!r.ok) console.error(`[agent] text to ${userId} was not delivered: ${r.error}`);
      return r.ok;
    }
    return false;
  },
  sendPhoto: (userId, image, caption) => telegram.sendPhotoToUser(userId, image, caption),
  // A user who is on the phone is also rung with the question, and can answer it on that call. For someone with no
  // chat at all, this call is the only way the question reaches them, and it keeps the question open.
  alsoAsk: async (userId, question) => (lastChannel.get(userId) === "voice" && callAgent ? callAgent(userId, `I need your answer to carry on with your chore. ${question.replace(/\nReply[^\n]*$/i, "")} Tell me your choice.`) : false),
});
setUserChannel(reach.channel);
intercepts.push(reach.intercept);

// Linking a site or a card: the link goes to the user's own chat or phone, never to a model.
const links = createLinks({
  send: (userId, text) => reach.channel.send(userId, text),
  saveLogin: async (userId, url, login) => {
    const { createIdentity, userVault } = await import("../lib/notte-identity");
    const vaultId = (await createIdentity(userId)).vaultId;
    if (!vaultId) throw new Error("no vault");
    await userVault(vaultId).save(url, login);
  },
  saveCard: async (userId, card) => {
    const { createIdentity, userVault } = await import("../lib/notte-identity");
    const vaultId = (await createIdentity(userId)).vaultId;
    if (!vaultId) throw new Error("no vault");
    await userVault(vaultId).saveCard(card);
  },
  deleteMessage: async (ref) => {
    const r = ref as { chatId?: number; messageId?: number; smsSid?: string } | undefined;
    if (r?.smsSid && sms) await redactSms(sms, r.smsSid);
    else if (r?.chatId !== undefined && r.messageId !== undefined) await telegram.deleteMessage({ chatId: r.chatId, messageId: r.messageId });
  },
  wallet: { status: walletStatus, connect: connectWallet },
  walletOwner: sharedWalletUser,
  mode: process.env.NOTTE_PAYMENT_MODE === "live" ? "live" : "test",
  remember: (userId, key, value) => memory.remember(userId, { kind: "fact", key, value }),
});


// The login handler is optional: it joins the intercepts when it is in the tree.
try {
  const path = "../lib/trust/credentials/channel";
  const mod = await import(path);
  // A login request goes wherever the user can read it: their Telegram chat, or a text to their phone.
  // The reply comes back on the same channel, is read by code, and is then deleted or blanked.
  mod.setCredentialChannel({
    send: async (u: string, text: string) => {
      if (!(await reach.channel.send(u, text))) throw new Error("no chat channel");
    },
    deleteMessage: async (ref: unknown) => {
      const r = ref as { chatId?: number; messageId?: number; smsSid?: string } | undefined;
      if (r?.smsSid && sms) await redactSms(sms, r.smsSid);
      else if (r?.chatId !== undefined && r.messageId !== undefined) await telegram.deleteMessage({ chatId: r.chatId, messageId: r.messageId });
    },
  });
  intercepts.unshift((m) => mod.credentialBroker().intercept(m));
  intercepts.unshift(links.intercept); // first: a LOGIN reply to a link form, before the chore login handler
  console.log("[agent] login handler attached");
} catch {
  console.log("[agent] no login handler in this build");
  intercepts.unshift(links.intercept);
}

/** The user always hears how a chore ended: in the chat, by a call back when approval is by phone, and by text if the call fails. */
async function tellResult(userId: string, text: string, origin?: Origin) {
  // Asked in the chat: answered in the chat, and the phone stays quiet.
  if (origin === "telegram") return void (await say(userId, text));
  // Asked on a call: called back. The chat gets it only if the call cannot be placed.
  if (origin === "voice") {
    const rang = (callAgent ? await callAgent(userId, text).catch(() => false) : false) || (callBack ? await callBack(text, userId).catch(() => false) : false);
    // The chat always gets a copy: a placed call may still ring out or reach voicemail, a call cannot carry a link,
    // and it cuts a long result short.
    await say(userId, text);
    void rang;
    return;
  }
  await say(userId, text);
  const called = (callAgent ? await callAgent(userId, text).catch(() => false) : false) || (callBack ? await callBack(text, userId).catch(() => false) : false);
  const phone = called ? undefined : (await contactOf(userId)).phone;
  if (phone && sms) {
    const r = await sendSms(sms, phone, text);
    if (!r.ok) console.error(`[agent] text message failed: ${r.error}`);
  }
}

// The task runner. Each chore is its own subagent: one runChore with its own browser session, its
// own doer and gatekeeper, its own trace. The talking model starts them and asks about them; it never
// drives a browser itself. Each user has their own queue: chores beyond the limit wait, a request
// that matches one already waiting or running is not started, and an addition is merged in.
// One chore at a time per user: two at once competed for the same approval and cancelled each other's.
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL_CHORES || 1);
type Meta = { bill?: Bill; origin?: Origin };
const queues = new Map<string, ReturnType<typeof makeQueue>>();
const queueOf = (userId: string) => queues.get(userId) ?? queues.set(userId, makeQueue(userId)).get(userId)!;
const billOfRun = (intent: PaymentIntent) => queues.get(intent.userId)?.list().find((t) => t.id === intent.runId)?.meta?.bill;

// The loop does not end when a chore does. The chore's result goes back to the talking model as an event, with all
// its memory and tools, and it decides what happens next: report it, start the chore again another way, or ask the
// user for the one thing that is missing. Two automatic tries per user in ten minutes, so it cannot spin.
const MAX_AUTO_TRIES = Number(process.env.MAX_AUTO_TRIES || 1);
async function decideNext(userId: string, instruction: string, report: { status: string; maybePaid?: boolean }, result: string, fallback: string, origin?: Origin): Promise<string> {
  if (process.env.ORCHESTRATE === "off") return fallback;
  const { status } = report;
  const used = autoTries.get(userId) ?? 0;
  // A run that pressed pay and could not confirm it is never started again by the agent: that is how a bill gets paid twice.
  const maybePaid = report.maybePaid === true || result.includes(PAID_UNVERIFIED);
  const left = status === "done" || status === "refused" || maybePaid ? 0 : Math.max(0, MAX_AUTO_TRIES - used);
  const event = [
    "[Event from your browser agent. This is not a message from the user.]",
    `The chore "${instruction.slice(0, 400)}" ended with status ${status}.`,
    `Its report: ${result}`,
    maybePaid ? "The payment may already have gone through. You cannot start this chore again from here. Tell the user exactly that: what was pressed, for how much, to whom, and that they should check with the seller or their statement before anything is paid again." :
    status === "done" ? "Tell the user the result in plain words, with the key facts (what, when, how much, confirmation)." :
    status === "refused" ? "Tell the user it was stopped and nothing was paid, and why." :
    left > 0
      ? `Decide the next step yourself. If the report shows a way forward that needs nothing from the user (another site, a direct airline or seller page it named, a clearer instruction), call start_chore now with again true and a better instruction that includes what was learned, then tell the user in one sentence what you are trying next. You have ${left} automatic ${left === 1 ? "try" : "tries"} left. If only the user can supply what is missing (a login, a choice, their details, an approval), ask them for exactly that. If you cannot tell which way forward is right, give them two or three numbered options and say which you would pick.`
      : "No automatic tries are left, so you cannot start a chore from here. Tell the user plainly what was done and what is still missing, then give them two or three numbered options for what to do next and say which you would pick.",
    origin === "telegram" ? "The user is in the Telegram chat. Everything for this chore happens there, with no phone call: a payment is approved by replying APPROVE and the passcode to the approval message in the chat. Never tell them to expect a call." : origin === "voice" ? "The user asked by phone. A payment is approved on a call with the keypad." : "",
    "Reply with the message for the user only.",
  ].filter(Boolean).join("\n");
  // The talking model gets its usual tools, except that starting or adding to a chore is refused by code once the
  // tries are used up or the payment may have gone through. The prompt says so too, but the prompt is not the limit.
  let started = 0;
  const base = depsFor(userId);
  const deps: ConverseDeps = {
    ...base,
    startChore: async (i, o) => {
      if (left - started <= 0) throw new Error(maybePaid ? "Not started: the payment may already have gone through. Only the user can ask for this again, after checking." : "Not started: no automatic tries are left. Ask the user what they want to do.");
      const r = await base.startChore(i, o);
      started += 1;
      autoTries.set(userId, used + started);
      return r;
    },
    addToChore: async () => ({ added: "none" as const }),
  };
  try {
    const reply = (await converse({ userId, channel: "agent", text: event }, deps)).trim();
    return reply || fallback;
  } catch (e) {
    console.error(`[agent] could not decide the next step for ${userId}: ${(e as Error).message}`);
    return fallback;
  }
}

function makeQueue(userId: string) {
  return createTaskQueue<Meta>({
    maxParallel: MAX_PARALLEL,
    // A follow-up answers where its parent was asked, but it is not the bill's chore: only the parent settles the bill.
    followUpMeta: (parent) => (parent?.origin ? { origin: parent.origin } : undefined),
    newId: () => `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    run: async (task) => {
      const { id: runId, instruction } = task;
      const bill = task.meta?.bill;
      const origin = task.meta?.origin;
      try {
        const req = { runId, userId, instruction, workspaceDir: workspaceFor(instruction, Boolean(bill)), mode: "live" as const };
        await store.startRun(req, { channel: "agent" });
        const abort = new AbortController();
        aborters.set(runId, abort);
        const report = await runChore(req, { store: watching(userId, runId), confirmer: origin === "telegram" ? chatConfirm.confirmer : confirmer, signal: abort.signal }).finally(() => aborters.delete(runId));
        // The browser stays open for a few minutes after the chore, so a screenshot can still be asked for.
        setTimeout(() => browsers.delete(runId), Math.max(0, Number(process.env.KEEP_BROWSER_SECONDS ?? 240)) * 1000).unref();
        await store.finishRun(report);
        // Paid: a receipt, or done with no payment (it was already paid). Declined: only when the user said no. A missed
        // approval, a gate refusal or a failure is "failed", for a person to look at; it is not the user's refusal.
        const userSaidNo = report.gate?.reasons.some((r) => /user declined/i.test(r)) === true;
        if (bill && billStore) await billStore.settleBill(bill.id, report.payment || report.status === "done" ? "paid" : userSaidNo ? "declined" : "failed");
        const paid = report.payment ? ` Receipt ${report.payment.receiptId}: ${usd(report.payment.amountCents)} to ${report.payment.payee}.` : "";
        await memory.remember(userId, { kind: "task", key: "current", value: `${instruction}: ${cancelled.has(runId) ? "stopped by the user" : report.status}. ${report.summary}`.slice(0, 400) }).catch(() => {});
        // The user said stop: say once what state it was left in, and decide nothing further.
        if (cancelled.delete(runId)) {
          await tellResult(userId, report.maybePaid ? `Stopped. ${report.summary.slice(0, 500)}` : "Stopped, as you asked. Nothing further will be done on it.", origin);
          return;
        }
        const lead =
          report.status === "done" ? "Your chore is finished." :
          report.status === "refused" ? "I stopped, and nothing was paid." :
          report.status === "needs_user" ? "I need something from you before I can go on." :
          "There was a problem and I stopped.";
        await tellResult(userId, await decideNext(userId, instruction, report, `${report.summary.slice(0, 900)}${paid}`, `${lead} ${report.summary.slice(0, 500)}${paid}`, origin), origin);
      } catch (e) {
        browsers.delete(runId);
        aborters.delete(runId);
        const wasStopped = cancelled.delete(runId);
        console.error(`[agent] run ${runId} ${wasStopped ? "was stopped" : "crashed"}: ${(e as Error).message}`);
        if (bill && billStore) await billStore.settleBill(bill.id, "failed").catch(() => {});
        await tellResult(userId, "There was a problem and the chore stopped. Nothing further was done.", origin);
      }
    },
  });
}

// The browser of each chore that is running now, so the user can watch it, get a picture of it, or stop it.
const browsers = new Map<string, { userId: string; sessionId: string; liveUrl: string }>();
const browsersOf = (userId: string) => [...browsers.values()].filter((b) => b.userId === userId);

/** The store a chore gets: the real one, plus a note of where its browser is, and a link for the user to watch it. */
function watching(userId: string, runId: string) {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "setViewer") {
        return async (id: string, urls: { liveUrl?: string; replayUrl?: string }) => {
          await (target as { setViewer?: (i: string, u: typeof urls) => Promise<void> }).setViewer?.(id, urls);
          const sessionId = /sessions\/([0-9a-f-]{36})/.exec(urls.liveUrl ?? "")?.[1];
          if (!urls.liveUrl || !sessionId) return;
          browsers.set(runId, { userId, sessionId, liveUrl: urls.liveUrl });
          await say(userId, `I have opened a browser for this. Watch it live, view only: ${urls.liveUrl}`);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as typeof store;
}

/** A picture of the user's running browser, sent to their chat. */
async function screenshot(userId: string): Promise<string> {
  const open = browsersOf(userId);
  if (open.length === 0) return "No browser is open for you right now. Ask me to do something and I will send a picture while it runs.";
  let sent = 0;
  for (const b of open) {
    const res = await fetch(`https://api.notte.cc/sessions/${b.sessionId}/page/screenshot`, { method: "POST", headers: { Authorization: `Bearer ${env("NOTTE_API_KEY")}` } }).catch(() => undefined);
    if (!res?.ok) continue;
    const r = await reach.channel.sendImage(userId, new Uint8Array(await res.arrayBuffer()), "Your agent's browser right now.");
    if (r.sent) sent += 1;
    else return "I took the picture, but I can only send pictures to Telegram, and your Telegram is not connected yet.";
  }
  return sent ? "Sent to your Telegram." : "I could not take the picture just now. The browser may have just closed.";
}

/** Stops the user's running chores by closing their browsers. The chore then ends and reports that it was stopped. */
async function stopChore(userId: string): Promise<string> {
  const queue = queueOf(userId);
  const running = queue.list().filter((t) => t.state === "running");
  const waiting = queue.cancelQueued();
  // Marked first, so the run that ends because of this is not retried and does not restart itself.
  for (const t of running) {
    cancelled.add(t.id);
    aborters.get(t.id)?.abort();
  }
  for (const b of browsersOf(userId)) await stopSession(b.sessionId).catch(() => {});
  if (running.length === 0 && waiting === 0) return "Nothing is running or waiting right now.";
  const parts = [running.length ? `${running.length === 1 ? "the chore that was running" : `${running.length} running chores`}` : "", waiting ? `${waiting} waiting ${waiting === 1 ? "chore" : "chores"}` : ""].filter(Boolean);
  return `Stopped ${parts.join(" and ")}. Nothing further will be done on ${running.length + waiting === 1 ? "it" : "them"}, and I will not start ${running.length + waiting === 1 ? "it" : "them"} again by myself.`;
}

/** Starts a chore, queues it, or refuses a repeat. The error text is written for the talking model to act on. */
async function startChore(userId: string, instruction: string, opts: { again?: boolean; bill?: Bill } = {}) {
  // A bill the watcher found has no origin: it is announced everywhere. Anything else answers where it was asked.
  const r = queueOf(userId).submit(instruction, { again: opts.again, meta: { bill: opts.bill, ...(opts.bill ? {} : { origin: lastChannel.get(userId) }) } });
  if (r.kind === "duplicate") {
    throw new Error(
      `This looks the same as a chore that is already ${r.of.state === "running" ? "running" : "waiting"}: "${r.of.instruction.slice(0, 120)}". It was not started. Ask the user whether this is the same chore or a second one. Only if they say it is a second one, call start_chore again with again set to true.`,
    );
  }
  if (r.kind === "queued") console.log(`[agent] queued at position ${r.position} for ${userId}: ${instruction.slice(0, 80)}`);
  return { runId: r.task.id };
}

/** An addition to a chore under way is merged in without asking. */
async function addToChore(userId: string, addition: string) {
  const r = queueOf(userId).amend(addition);
  if (!r) return { added: "none" as const };
  console.log(`[agent] addition ${r.kind === "merged" ? "merged into a waiting chore" : "queued as a follow-up"} for ${userId}: ${addition.slice(0, 80)}`);
  return { added: r.kind, runId: r.task.id };
}

async function status(userId: string) {
  const tasks = queueOf(userId).list();
  const running = tasks.filter((t) => t.state === "running").map((t) => `"${t.instruction.slice(0, 60)}" has been running for ${Math.round((Date.now() - (t.startedAt ?? Date.now())) / 1000)} seconds`);
  const waiting = tasks.filter((t) => t.state === "queued").map((t) => `"${t.instruction.slice(0, 60)}"`);
  const last = await store.latestRun(userId);
  return [running.length ? `Running now: ${running.join("; ")}.` : "Nothing is running.", waiting.length ? `Waiting in the queue: ${waiting.join("; ")}.` : "", `Most recent in the records: ${last}`].filter(Boolean).join(" ");
}

/** Helpers the talking agent starts itself. Recorded as a run of its own, so the console shows every helper's steps. */
async function lookUp(userId: string, helpers: Array<{ name: string; task: string; startUrl?: string }>) {
  const runId = `live-${Date.now()}-help`;
  const req = { runId, userId, instruction: `Helpers: ${helpers.map((h) => `${h.name}: ${h.task}`).join(" | ")}`.slice(0, 600), workspaceDir: webWorkspace, mode: "live" as const };
  await store.startRun(req, { channel: "helpers" });
  const parent = { req, sessionId: "", store, elements: new Map(), vault: { sites: {} }, mask: emptyMask(), siteUrls: {} } as unknown as DoerCtx;
  const reports = await runLookupHelpers(parent, helpers).catch((e: Error) => [{ name: "helpers", answer: `The helpers failed: ${e.message}`, steps: 0, ok: false }]);
  await store.finishRun({ runId, status: reports.some((r) => r.ok) ? "done" : "failed", summary: reports.map((r) => `${r.name}: ${r.answer}`).join(" | ").slice(0, 900), ruleChecks: [] } as never).catch(() => {});
  return reports.map((r) => ({ name: r.name, answer: r.answer, ...("pageUrl" in r && r.pageUrl ? { pageUrl: r.pageUrl } : {}), ok: r.ok }));
}

/** What the talking model can do for one user, the same on chat and on calls. */
function depsFor(userId: string): ConverseDeps {
  return {
    memory,
    startChore: (instruction, opts) => startChore(userId, instruction, opts),
    addToChore: (addition) => addToChore(userId, addition),
    screenshot: () => screenshot(userId),
    stopChore: () => stopChore(userId),
    linkSite: (site) => links.linkSite(userId, site),
    linkPayment: (method) => links.linkPayment(userId, method),
    pastChores: async () => ("recentRuns" in store ? await (store as unknown as PgStore).recentRuns(userId) : []).map(({ instruction, status, startedAt }) => ({ instruction: instruction.slice(0, 500), status, startedAt })),
    answerPending: async (answer) => {
      const r = await reach.intercept({ userId, text: answer });
      return r.consumed ? (r.reply ?? "Passed on to the chore.") : "No chore is waiting for an answer right now.";
    },
    runHelpers: (helpers) => lookUp(userId, helpers),
    status: () => status(userId),
  };
}

// Bills. Only the Postgres store knows about them; over HTTP (inside a smol machine) the watcher is off.
const billStore = "dueBills" in store ? (store as unknown as PgStore) : undefined;
const lookahead = Number(process.env.BILL_LOOKAHEAD_DAYS || 3);
const dueBills = async (userId?: string) => (billStore ? billStore.dueBills(userId, lookahead) : []);
const describeBills = (bills: Bill[]) =>
  bills.length ? bills.map((b) => `${b.payee}, ${usd(b.amountCents)}, due ${spokenDate(b.dueDate)}`).join("; ") : "Nothing is due in the next few days.";

// The bill watcher: when anyone's bill is nearly due, start paying it. Nothing is paid without the
// approval, which is where the user hears about the bill. A bill is claimed first, so it is never started twice.
async function lookForDueBills() {
  if (!billStore) return;
  for (const bill of await dueBills()) {
    if (!(await billStore.claimBill(bill.id))) continue;
    const instruction = `Pay my ${bill.payee} bill of ${usd(bill.amountCents)}, due ${bill.dueDate}. ${process.env.BILL_INSTRUCTION_HINT ?? ""}`.trim();
    const r = queueOf(bill.userId).submit(instruction, { meta: { bill } });
    if (r.kind === "duplicate") {
      // The user already asked for this one. That chore now carries the bill, so its result settles it; the bill
      // stays claimed, so it is not announced again and the watcher does not start a second payment.
      r.of.meta = { ...r.of.meta, bill };
      console.log(`[agent] bill ${bill.id} for ${bill.userId} is covered by a chore already under way`);
      continue;
    }
    console.log(`[agent] bill due ${bill.dueDate} for ${bill.userId}: ${bill.payee} ${usd(bill.amountCents)}, chore ${r.kind}`);
    await say(bill.userId, `Your ${bill.payee} bill of ${usd(bill.amountCents)} is due on ${spokenDate(bill.dueDate)}. I am getting it ready and will ask you to approve the payment.`);
  }
}
if (billStore && process.env.BILL_WATCH !== "off") {
  setInterval(() => void lookForDueBills().catch((e) => console.error(`[agent] bill watch failed: ${e.message}`)), Number(process.env.BILL_WATCH_SECONDS || 60) * 1000);
  console.log("[agent] watching for due bills");
}

console.log(`[agent] listening for every registered user. Workspaces ${billWorkspace} and ${webWorkspace}, confirmer ${process.env.CONFIRMER || "chat"}, store over ${via}`);
await telegram.run();
