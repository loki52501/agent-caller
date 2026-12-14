// The phone as a channel. When the user calls the agent's number, Vapi asks this server which
// assistant should answer (an "assistant-request"). We answer with an assistant built for that
// caller: it knows what the agent remembers about them and has the same tools as the chat model.
//
// Caller ID can be faked, so a call can start chores and ask questions but can never pay:
// any payment still triggers the approval call back to the registered phone, with the passcode.
import { randomBytes } from "node:crypto";
import { buildTools, systemPrompt } from "../agent/converse";
import { modelFor, voiceProvider } from "../agent/model-settings";
import type { ConverseDeps } from "../contracts/types";

export type VapiInboundOptions = {
  publicBaseUrl: string;
  /** Registered phone number -> user id. */
  userForNumber: (number: string) => string | undefined | Promise<string | undefined>;
  nameOf?: (userId: string) => string | Promise<string>;
  depsFor: (userId: string) => ConverseDeps;
  /** For a number with no account: an assistant to answer with, such as a sign-up offer. Undefined refuses the call. */
  unknownCaller?: (number: string) => Promise<unknown | undefined>;
  /** Extra tools for the voice model, each a plain async function returning text. */
  extraTools?: Record<string, { description: string; run: (userId: string) => Promise<string> }>;
};

type ToolCall = { id: string; function?: { name?: string; arguments?: unknown } };

/**
 * Live turn taking, the settings the owner's Browser_agent assistant runs with: the caller can cut
 * the agent off at any moment, the greeting included, after 0.2 seconds of speech, and the agent
 * waits a little longer before answering when the caller pauses mid-sentence.
 */
export const TURN_TAKING = {
  startSpeakingPlan: { waitSeconds: 0.8, smartEndpointingPlan: { provider: "livekit", waitFunction: "700 + 4000 * max(0, x-0.5)" } },
  stopSpeakingPlan: { numWords: 0, voiceSeconds: 0.2, backoffSeconds: 1 },
  firstMessageInterruptionsEnabled: true,
  backgroundSpeechDenoisingPlan: { smartDenoisingPlan: { enabled: true } },
  voice: { provider: "vapi", voiceId: "Elliot", version: "2" },
  transcriber: { provider: "soniox", model: "stt-rt-v6", language: "en", languages: ["en"], fallbackPlan: { autoFallback: { enabled: true } } },
  // Long chores should not drop a quiet line.
  silenceTimeoutSeconds: 600,
  maxDurationSeconds: 3600,
} as const;

const VOICE_RULES = [
  "You are on a live phone call. If the caller starts talking while you speak, you are cut off: do not repeat or finish what you were saying. Listen, then answer what they just said. Go back to your unfinished point only if it still matters, in one short sentence. Never talk over the caller.",
  "Keep every reply under two sentences, unless you are reading out a result.",
  "This call continues the conversation shown under 'Earlier conversation'. Do not start from the beginning, do not greet twice, and never ask again for something the caller already answered there or that you remember. If you were in the middle of asking questions for a request, carry on from the next unanswered one.",
  "Never say a chore is finished, and never state a result, unless a tool result gave it to you. If a tool call fails or returns nothing, say plainly that you cannot reach the agent right now and nothing is running.",
  "When a chore will take a while, say you will call back when it is finished or if there is a problem, and ask if there is anything else. Anything else they ask runs alongside.",
  "Never read out a passcode, password or card number, and never ask for one on this call. Payments are approved on a separate call back with the keypad.",
  "If a chore needs a login for a site, or a form to fill in, the caller gets it in their Telegram chat, and they reply there. When the caller asks to log in to, connect or link a site, call link_site at once; for a card, link_payment. Never say that something is being sent or was sent unless a tool result in this call said so: saying it without a tool call sends nothing. Repeat what the tool returned, in one sentence. If they have no Telegram chat connected, tell them to open Telegram, message the agent's bot and send their mobile number to connect it. Texts are not working today. Never ask them to say a username or password on the call, and if they start to, stop them.",
  "If you opened this call by asking for the caller's choice or answer for a running chore, call answer_question with what they say, then tell them you passed it on. If you opened by reporting a result with options, and they choose one, start it with start_chore.",
  "When they ask what is due, call due_bills.",
].join(" ");

const QUESTION_WINDOW_MS = 30 * 60 * 1000;

export function createVapiInbound(opts: VapiInboundOptions) {
  const calls = new Map<string, string>(); // one-time token -> user id
  const base = opts.publicBaseUrl.replace(/\/$/, "");

  async function assistantFor(userId: string) {
    const token = randomBytes(18).toString("hex");
    calls.set(token, userId);
    setTimeout(() => calls.delete(token), 30 * 60 * 1000).unref();
    const deps = opts.depsFor(userId);
    const [items, activity, turns] = await Promise.all([deps.memory.recall(userId), deps.status().catch(() => ""), deps.memory.history(userId, 10).catch(() => [])]);
    const earlier = turns.map((t) => `${t.role === "user" ? "Caller" : "You"} (${t.channel}): ${t.text.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
    // If the last thing said was the agent's own question, and it is recent, the call opens by picking it up.
    const last = turns[turns.length - 1];
    const open = last && last.role === "agent" && /\?\s*$/.test(last.text.trim()) && Date.now() - new Date(last.at).getTime() < QUESTION_WINDOW_MS ? last.text.trim() : undefined;
    const first = (await opts.nameOf?.(userId))?.split(" ")[0];
    const name = first ? ` ${first}` : "";
    const server = { url: `${base}/api/vapi/tool?token=${token}` };
    const fn = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
      type: "function",
      function: { name, description, parameters: { type: "object", properties, required } },
      server,
    });
    const kind = { type: "string", enum: ["preference", "fact", "task"] };
    return {
      name: "Personal agent",
      firstMessage: open ? `Hi${name}, picking up where we left off. ${open.slice(0, 240)}` : `Hi${name}, this is your agent. What do you need?`,
      ...TURN_TAKING,
      // The transcript comes back when the call ends, so the next call or chat carries on from it.
      server: { url: `${base}/api/vapi/events?token=${token}` },
      serverMessages: ["end-of-call-report"],
      model: {
        provider: voiceProvider(),
        model: modelFor("voice"),
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `${systemPrompt(items, new Date(), activity)}\n\n${VOICE_RULES}\n\nEarlier conversation, oldest first:\n${earlier || "(none yet)"}`,
          },
        ],
        tools: [
          fn("start_chore", "Start a chore in the background. The caller is called back to approve any payment.", { instruction: { type: "string" }, again: { type: "boolean", description: "True only after the caller said they want a second copy of a chore already under way." } }, ["instruction"]),
          fn("prepare_request", "What to ask before starting a chore. Call it before start_chore for anything that is not a plain lookup.", { request: { type: "string" } }, ["request"]),
          fn("add_to_chore", "Add something to a chore already under way. Do not ask the caller first.", { addition: { type: "string" } }, ["addition"]),
          fn("send_screenshot", "Send the caller a picture of what the agent's browser shows right now, to their chat."),
          fn("stop_chore", "Stop what the agent is doing in the browser right now."),
          fn("link_site", "Send the caller a short login form for one of their own sites, in their Telegram chat. They reply there and it is saved in their vault. Call it as soon as they ask to log in to, connect or link a site.", { site: { type: "string", description: "The site's address, such as letterboxd.com" } }, ["site"]),
          fn("link_payment", "Let the caller save a way to pay. method link (default) sends the link to Notte's payment page (Link) to their Telegram chat, where they add the card themselves; method form sends a card form to the chat instead. Never take a card number on the call.", { method: { type: "string", enum: ["link", "form"] } }),
          fn("past_chores", "The caller's finished chores, newest first, with the exact instruction of each. Use when they ask to do one again."),
          fn("answer_question", "A running chore asked the caller a question and they have just answered on this call. Pass the answer on.", { answer: { type: "string" } }, ["answer"]),
          fn("status", "One line on the caller's chores."),
          fn("remember", "Save a lasting preference or fact about the caller.", { kind, key: { type: "string" }, value: { type: "string" } }, ["kind", "key", "value"]),
          fn("forget", "Remove one remembered item.", { kind, key: { type: "string" } }, ["kind", "key"]),
          ...Object.entries(opts.extraTools ?? {}).map(([name, t]) => fn(name, t.description)),
          { type: "endCall" },
        ],
      },
    };
  }

  /** Saves what was said on a call as conversation turns, so nothing has to be repeated next time. */
  async function saveTranscript(userId: string, body: unknown) {
    const m = (body as { message?: { artifact?: { messages?: Array<{ role?: string; message?: string; time?: number }> }; transcript?: string } }).message ?? {};
    const memory = opts.depsFor(userId).memory;
    const said = (m.artifact?.messages ?? []).filter((x) => (x.role === "user" || x.role === "bot" || x.role === "assistant") && x.message?.trim());
    if (said.length === 0 && m.transcript?.trim()) {
      await memory.appendTurn(userId, { role: "agent", channel: "voice", text: `Phone call transcript: ${m.transcript.trim().slice(0, 2000)}`, at: new Date().toISOString() }).catch(() => {});
      return;
    }
    for (const x of said.slice(-30)) {
      await memory
        .appendTurn(userId, { role: x.role === "user" ? "user" : "agent", channel: "voice", text: x.message!.trim().slice(0, 1000), at: new Date(x.time ?? Date.now()).toISOString() })
        .catch(() => {});
    }
  }

  /** Handles the inbound webhooks. Returns undefined for paths that are not ours. */
  async function handle(path: string, query: URLSearchParams, body: unknown): Promise<{ status: number; json: unknown } | undefined> {
    const msg = (body as { message?: { type?: string; call?: { customer?: { number?: string } }; toolCallList?: ToolCall[] } })?.message;
    if (path === "/api/vapi/inbound") {
      if (msg?.type !== "assistant-request") return { status: 200, json: {} };
      const userId = await opts.userForNumber(msg.call?.customer?.number ?? "");
      if (!userId) {
        const offer = await opts.unknownCaller?.(msg.call?.customer?.number ?? "");
        return { status: 200, json: offer ? { assistant: offer } : { error: "This number is not set up for this agent." } };
      }
      return { status: 200, json: { assistant: await assistantFor(userId) } };
    }
    if (path === "/api/vapi/events") {
      const userId = calls.get(query.get("token") ?? "");
      if (!userId) return { status: 404, json: { error: "no such call" } };
      if (msg?.type === "end-of-call-report") await saveTranscript(userId, body);
      return { status: 200, json: {} };
    }
    if (path === "/api/vapi/tool") {
      const userId = calls.get(query.get("token") ?? "");
      if (!userId) return { status: 404, json: { error: "no such call" } };
      if (msg?.type !== "tool-calls") return { status: 200, json: {} };
      const tools = buildTools(userId, opts.depsFor(userId)) as unknown as Record<string, { execute: (input: unknown, o: unknown) => Promise<unknown> }>;
      const results = [];
      for (const call of msg.toolCallList ?? []) {
        const name = call.function?.name ?? "";
        const raw = call.function?.arguments;
        const args = typeof raw === "string" ? JSON.parse(raw || "{}") : (raw ?? {});
        let result: string;
        try {
          if (opts.extraTools?.[name]) result = await opts.extraTools[name].run(userId);
          else if (tools[name]) result = JSON.stringify(await tools[name].execute(args, {}));
          else result = "That tool does not exist.";
        } catch (e) {
          result = `That did not work: ${(e as Error).message}`;
        }
        results.push({ toolCallId: call.id, result: result.replace(/\s+/g, " ").slice(0, 900) });
      }
      return { status: 200, json: { results } };
    }
    return undefined;
  }

  return { handle, assistantFor };
}
