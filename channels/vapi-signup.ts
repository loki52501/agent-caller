// Sign-up with no web page: by phone call, or by a text that triggers the same call.
//
// Someone with an invite for their number calls or texts the agent. The agent calls that number
// back, which proves they hold the phone, since we dialed the number on the invite ourselves.
// On that call they say their name and a daily limit, and type a passcode on the keypad twice.
//
// Caller ID can be faked, so nothing is created on the first, inbound call. And the same limit
// as the approval call applies: Vapi's call model sees the keypad digits. They never reach our
// own models, logs or traces.
import { randomBytes } from "node:crypto";
import type { Accounts } from "../accounts/service";
import { RegistrationFailed } from "../accounts/service";
import { modelFor, voiceProvider } from "../agent/model-settings";
import { TURN_TAKING } from "./vapi-inbound";

export type VapiSignupOptions = {
  accounts: Accounts;
  apiKey: string;
  phoneNumberId: string;
  publicBaseUrl: string;
  /**
   * True: anyone who calls or texts from a number with no account is asked whether they want to register.
   * False: only numbers that were invited are offered sign-up, and everyone else is refused.
   */
  openSignup?: boolean;
  /** One more sentence for the end of a successful sign-up call, such as a code to type into a chat. Built by code. */
  closingFor?: (phone: string) => string | undefined;
  /** Sent after the account exists, for example the Telegram link by text. */
  onRegistered?: (r: { userId: string; phone: string; name: string; telegramCode: string }) => Promise<void>;
  fetch?: typeof fetch;
  callBackDelayMs?: number;
};

type ToolCall = { id: string; function?: { name?: string; arguments?: unknown } };

export function createVapiSignup(opts: VapiSignupOptions) {
  const http_ = opts.fetch ?? fetch;
  const base = opts.publicBaseUrl.replace(/\/$/, "");
  const offers = new Map<string, string>(); // token -> phone that called in
  const signups = new Map<string, { phone: string; tries: number }>(); // token -> phone we called back
  const expire = <T>(m: Map<string, T>, k: string) => setTimeout(() => m.delete(k), 20 * 60 * 1000).unref();
  const fn = (name: string, description: string, url: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
    type: "function",
    function: { name, description, parameters: { type: "object", properties, required } },
    server: { url },
  });

  /** Makes sure the number may sign up: it already has an invite, or sign-up is open and one is created now. */
  async function allow(phone: string): Promise<boolean> {
    if (await opts.accounts.hasInviteFor(phone).catch(() => false)) return true;
    if (!opts.openSignup) return false;
    return opts.accounts.createInvite(phone).then(() => true, () => false);
  }

  /** The assistant for an inbound call from a number with no account. Undefined when that number may not sign up. */
  async function offerFor(phone: string) {
    if (!opts.openSignup && !(await opts.accounts.hasInviteFor(phone).catch(() => false))) return undefined;
    const token = randomBytes(18).toString("hex");
    offers.set(token, phone);
    expire(offers, token);
    return {
      name: "Sign-up offer",
      firstMessage: "Hi, this is a personal agent. I do not have an account for this number. Are you here to register? It takes about a minute.",
      ...TURN_TAKING,
      maxDurationSeconds: 120,
      model: {
        provider: voiceProvider(),
        model: modelFor("voice"),
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "The caller's number has no account. You asked whether they are here to register. If they say yes, call request_signup. When it returns, say the sentence in its result word for word, and only then end the call. Never end the call with only a goodbye. If they say no, or they wanted something else, say that this agent only works for registered numbers, say goodbye and end the call. If they ask what this is, say in one sentence: a personal agent that pays bills and runs errands for you, and only moves money after you approve it with a passcode. Do not collect any details on this call, and never ask for a passcode here. Keep every reply under two sentences.",
          },
        ],
        tools: [fn("request_signup", "The caller wants an account. Schedules a call back to their number.", `${base}/api/vapi/signup-offer?token=${token}`), { type: "endCall" }],
      },
    };
  }

  /** Calls the invited number to do the sign-up. Returns false when the call could not be placed. */
  async function callToSignUp(phone: string): Promise<boolean> {
    const token = randomBytes(18).toString("hex");
    signups.set(token, { phone, tries: 0 });
    expire(signups, token);
    const res = await http_("https://api.vapi.ai/call", {
      method: "POST",
      headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        phoneNumberId: opts.phoneNumberId,
        customer: { number: phone },
        assistant: {
          name: "Sign-up",
          firstMessage: "Hi, this is your personal agent, calling back to set up your account. First, what is your name?",
          ...TURN_TAKING,
          maxDurationSeconds: 300,
          keypadInputPlan: { enabled: true, delimiters: ["#"], timeoutSeconds: 4 },
          model: {
            provider: voiceProvider(),
            model: modelFor("voice"),
            temperature: 0,
            messages: [
              {
                role: "system",
                content: [
                  "You are setting up one new account on a phone call. Ask one thing at a time, in this order.",
                  "1. Their name. Repeat it back once to check.",
                  "2. The most the agent may spend in one day, in dollars. Suggest 300 if they are unsure.",
                  "3. A passcode of 6 to 8 digits, typed on the phone keypad followed by the pound key. Say it must not be a simple run or one digit repeated. Never ask them to say it aloud, and never say the digits yourself.",
                  "4. Ask them to type the same passcode again, followed by pound.",
                  "Then call finish_signup with the name, the limit, and the two passcode entries exactly as typed. Say only what the tool result tells you to say. If it asks for something again, ask for just that.",
                  "If the caller starts talking while you speak, stop and listen. Keep every reply under two sentences. Do not discuss anything else.",
                ].join(" "),
              },
            ],
            tools: [
              fn(
                "finish_signup",
                "Creates the account from what the caller gave.",
                `${base}/api/vapi/signup?token=${token}`,
                { name: { type: "string" }, dailyCapUsd: { type: "number" }, passcode: { type: "string", description: "First keypad entry, digits only." }, passcodeAgain: { type: "string", description: "Second keypad entry, digits only." } },
                ["name", "dailyCapUsd", "passcode", "passcodeAgain"],
              ),
              { type: "endCall" },
            ],
          },
        },
      }),
    });
    if (!res.ok) console.error(`[signup] could not place the sign-up call: HTTP ${res.status}`);
    return res.ok;
  }

  const answer = (calls: ToolCall[], text: string) => ({ status: 200, json: { results: calls.map((c) => ({ toolCallId: c.id, result: text })) } });

  /** Handles the two sign-up webhooks. Returns undefined for paths that are not ours. */
  async function handle(path: string, query: URLSearchParams, body: unknown): Promise<{ status: number; json: unknown } | undefined> {
    if (path !== "/api/vapi/signup-offer" && path !== "/api/vapi/signup") return undefined;
    const msg = (body as { message?: { type?: string; toolCallList?: ToolCall[] } })?.message;
    const token = query.get("token") ?? "";
    if (msg?.type !== "tool-calls") return { status: 200, json: {} };
    const calls = msg.toolCallList ?? [];

    if (path === "/api/vapi/signup-offer") {
      const phone = offers.get(token);
      if (!phone) return { status: 404, json: { error: "no such call" } };
      offers.delete(token);
      if (!(await allow(phone))) return answer(calls, "Say: I cannot register this number right now. Goodbye. Then end the call.");
      // After this call has ended, so the line is free.
      setTimeout(() => void callToSignUp(phone), opts.callBackDelayMs ?? 8000);
      return answer(calls, "Say exactly: I will call you back on this number in a few seconds to set it up. Goodbye. Then end the call.");
    }

    const s = signups.get(token);
    if (!s) return { status: 404, json: { error: "no such call" } };
    const raw = calls[0]?.function?.arguments;
    const a = (typeof raw === "string" ? JSON.parse(raw || "{}") : (raw ?? {})) as { name?: string; dailyCapUsd?: number; passcode?: string; passcodeAgain?: string };
    const first = String(a.passcode ?? "").replace(/\D/g, "");
    const second = String(a.passcodeAgain ?? "").replace(/\D/g, "");
    s.tries += 1;
    if (s.tries > 4) {
      signups.delete(token);
      return answer(calls, "Say: I could not set this up on this call. Please call again later. Goodbye. Then end the call.");
    }
    if (!first || first !== second) return answer(calls, "The two passcodes did not match. Ask them to type the passcode on the keypad again, then once more to confirm, each followed by pound.");
    try {
      const r = await opts.accounts.registerVerifiedPhone({ phone: s.phone, name: String(a.name ?? ""), passcode: first, dailyCapUsd: Number(a.dailyCapUsd) });
      signups.delete(token);
      await opts.onRegistered?.({ ...r, phone: s.phone, name: String(a.name ?? "") }).catch(() => {});
      const closing = opts.closingFor?.(s.phone);
      return answer(calls, `Say: Your account is ready. You can call or text this number any time. I will only pay anything after you approve it with your passcode. ${closing ?? "I am sending you a text with a link to connect Telegram."} Goodbye. Then end the call.`);
    } catch (e) {
      const why = e instanceof RegistrationFailed ? e.message : "Something went wrong on our side.";
      if (!(e instanceof RegistrationFailed)) console.error(`[signup] ${(e as Error).message}`);
      return answer(calls, `It was not created: ${why} Tell the caller that, and ask again for just the part that needs fixing.`);
    }
  }

  /** For a text from an unknown number: starts the sign-up call when that number may sign up. */
  async function startFor(phone: string): Promise<boolean> {
    return (await allow(phone)) && callToSignUp(phone);
  }

  return { offerFor, callToSignUp, startFor, handle, openSignup: Boolean(opts.openSignup) };
}
