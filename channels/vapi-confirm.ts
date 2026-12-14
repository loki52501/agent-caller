// Payment approval by phone, through Vapi.
// The call says the payee and the amount, the user types their passcode on the keypad
// and presses #, and Vapi sends the digits to our webhook, where code checks them.
//
// What the user hears is built by code from the payment, so a web page cannot change it.
// The assistant is created for this one call (a transient assistant), so the saved Vapi
// assistant is never touched.
//
// Honest limit: Vapi adds keypad entries to its call model's conversation, so the passcode
// is seen by Vapi's model and stays in Vapi's call record. It never reaches our own models,
// our logs, our database (beyond the hash check) or traceroot. The Twilio keypad call in
// lib/trust/confirmers/voice.ts keeps it out of every model and is the stricter choice.
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { ConfirmResult, Confirmer, PaymentIntent, Store } from "../contracts/types";
import { modelFor, voiceProvider } from "../agent/model-settings";
import { TURN_TAKING } from "./vapi-inbound";

/**
 * What to say on a result call: the outcome and the first sentence or two, short enough to hear
 * in about ten seconds. The full text is in the user's chat. A long read-out on the phone is the
 * one thing people try to interrupt.
 */
export function spokenResult(text: string, maxChars = 230): string {
  const clean = text.replace(/\s+/g, " ").replace(/https?:\/\/\S+/g, "a link").trim();
  if (clean.length <= maxChars) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+/g) ?? [clean];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > maxChars) break;
    out += s;
  }
  return `${(out || clean.slice(0, maxChars)).trim()} I sent the full details to your chat.`;
}

export type VapiConfirmOptions = {
  store: Store;
  apiKey: string;
  phoneNumberId: string;
  /** The phone that rings: one number, or a lookup by user for a multi-user agent. */
  to: string | ((userId: string) => Promise<string | undefined>);
  /** Public https address that reaches the webhook server. */
  publicBaseUrl: string;
  fetch?: typeof fetch;
  maxCallMs?: number;
  pollMs?: number;
  /** An extra sentence for the approval call, such as the bill's due date. Built by code, never by a model. */
  noteFor?: (intent: PaymentIntent) => string | undefined;
  /** Other webhooks served on the same port: return undefined to pass. A form body arrives as a plain object. */
  extra?: (path: string, query: URLSearchParams, body: unknown, headers: Record<string, string | string[] | undefined>) => Promise<{ status: number; json?: unknown; xml?: string } | undefined>;
};

type Pending = { intent: PaymentIntent; settle: (r: ConfirmResult) => void };

const usd = (cents: number) => {
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  return `${dollars.toLocaleString("en-US")} dollars${rest ? ` and ${rest} cents` : ""}`;
};

export function spokenRequest(intent: PaymentIntent, note?: string): string {
  return `This is your personal agent. ${note ? `${note} ` : ""}I am about to pay ${usd(intent.amountCents)} to ${intent.payee}. To approve, type your passcode on the keypad and press pound. To cancel, hang up.`;
}

export function createVapiConfirm(opts: VapiConfirmOptions) {
  const http_ = opts.fetch ?? fetch;
  const pending = new Map<string, Pending>(); // by one-time webhook token
  const phoneOf = async (userId: string) => (typeof opts.to === "string" ? opts.to : await opts.to(userId));

  /** Handles one tool-calls message from Vapi. Returns the JSON to answer with. */
  async function handleWebhook(token: string | null, body: unknown): Promise<{ status: number; json: unknown }> {
    const p = token ? pending.get(token) : undefined;
    const msg = (body as { message?: { type?: string; toolCallList?: Array<{ id: string; function?: { name?: string; arguments?: unknown } }> } })?.message;
    if (!p) return { status: 404, json: { error: "no such call" } };
    if (msg?.type !== "tool-calls") return { status: 200, json: {} };
    const results = [];
    for (const call of msg.toolCallList ?? []) {
      const raw = call.function?.arguments;
      const args = (typeof raw === "string" ? JSON.parse(raw || "{}") : raw) as { digits?: string } | undefined;
      const digits = String(args?.digits ?? "").replace(/\D/g, "");
      let say: string;
      if (!digits) say = "No passcode was received. Ask the caller to type it again and press pound.";
      else {
        const verdict = await opts.store.checkPasscode(p.intent.userId, digits);
        if (verdict === "ok") {
          p.settle({ ok: true });
          say = "The passcode is correct. Say: Approved. I am making the payment now. It takes about a minute. I will call you back when it is finished, or if there is a problem. Goodbye. Then end the call.";
        } else if (verdict === "locked") {
          p.settle({ ok: false, why: "locked" });
          say = "Too many wrong passcodes. Say: Approvals are locked for fifteen minutes and nothing was paid. Goodbye. Then end the call.";
        } else say = "That passcode is not right. Say: That passcode is not right, please type it again and press pound.";
      }
      results.push({ toolCallId: call.id, result: say });
    }
    return { status: 200, json: { results } };
  }

  function serve(port: number): Promise<http.Server> {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://local");
      if (req.method !== "POST") return void res.writeHead(404).end();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let out: { status: number; json?: unknown; xml?: string } | undefined;
      try {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const isForm = String(req.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded");
        const body = isForm ? Object.fromEntries(new URLSearchParams(rawBody)) : JSON.parse(rawBody || "{}");
        out = url.pathname === "/api/vapi/approve" ? await handleWebhook(url.searchParams.get("token"), body) : await opts.extra?.(url.pathname, url.searchParams, body, req.headers);
        if (!out) return void res.writeHead(404).end();
        if (out.xml !== undefined) return void res.writeHead(out.status, { "content-type": "text/xml" }).end(out.xml);
      } catch {
        // The body can hold the passcode, so nothing from it is logged.
        out = { status: 400, json: { error: "bad request" } };
      }
      res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.json));
    });
    return new Promise((resolve) => server.listen(port, () => resolve(server)));
  }

  const confirmer: Confirmer = {
    async confirm(intent) {
      const token = randomBytes(18).toString("hex");
      let settled: ConfirmResult | undefined;
      let done!: (r: ConfirmResult) => void;
      const result = new Promise<ConfirmResult>((resolve) => (done = resolve));
      const settle = (r: ConfirmResult) => {
        if (settled) return;
        settled = r;
        pending.delete(token);
        done(r);
      };
      pending.set(token, { intent, settle });
      const to = await phoneOf(intent.userId);
      if (!to) {
        // No phone on file means nobody can approve, which is a refusal.
        settle({ ok: false, why: "no_answer" });
        return result;
      }

      const res = await http_("https://api.vapi.ai/call", {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: opts.phoneNumberId,
          customer: { number: to },
          assistant: {
            name: "Payment approval",
            firstMessage: spokenRequest(intent, opts.noteFor?.(intent)),
            // The caller can cut in at any moment, the opening sentence included.
            ...TURN_TAKING,
            maxDurationSeconds: 120,
            keypadInputPlan: { enabled: true, delimiters: ["#"], timeoutSeconds: 4 },
            model: {
              provider: voiceProvider(),
              model: modelFor("voice"),
              temperature: 0,
              messages: [
                {
                  role: "system",
                  content:
                    "You are on a short phone call to approve one payment. You already said which payment. Your only job: when the caller enters digits on the keypad, call check_passcode with exactly those digits, then say only what the tool result tells you to say. Never say the digits aloud. Never ask the caller to speak the passcode. If the caller speaks digits, ask them to use the keypad. Do not discuss anything else, do not change the payee or amount, and do not approve anything yourself.",
                },
              ],
              tools: [
                {
                  type: "function",
                  function: {
                    name: "check_passcode",
                    description: "Checks the digits the caller typed on the keypad. Returns what to say next.",
                    parameters: { type: "object", properties: { digits: { type: "string", description: "The digits typed on the keypad, nothing else." } }, required: ["digits"] },
                  },
                  server: { url: `${opts.publicBaseUrl.replace(/\/$/, "")}/api/vapi/approve?token=${token}` },
                },
                { type: "endCall" },
              ],
            },
          },
        }),
      });
      const call = (await res.json().catch(() => ({}))) as { id?: string; message?: unknown };
      if (!res.ok || !call.id) {
        console.error(`[vapi] could not place the call: HTTP ${res.status} ${JSON.stringify(call.message ?? "").slice(0, 200)}`);
        settle({ ok: false, why: "no_answer" });
        return result;
      }

      // The call ending without a correct passcode is a refusal: hung up, not answered, or timed out.
      const deadline = Date.now() + (opts.maxCallMs ?? 150_000);
      void (async () => {
        while (!settled && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, opts.pollMs ?? 3000));
          const s = (await http_(`https://api.vapi.ai/call/${call.id}`, { headers: { authorization: `Bearer ${opts.apiKey}` } })
            .then((r) => r.json())
            .catch(() => ({}))) as { status?: string; endedReason?: string };
          if (s.status === "ended") settle({ ok: false, why: /no-answer|busy|voicemail|failed/i.test(s.endedReason ?? "") ? "no_answer" : "declined" });
        }
        settle({ ok: false, why: "no_answer" });
      })();
      return result;
    },
  };

  /**
   * Calls the user to tell them how a chore ended: finished, stopped, or hit a problem.
   * The words are built by code from the result. Returns false when the call could not be placed.
   */
  async function announce(text: string, userId = ""): Promise<boolean> {
    const to = await phoneOf(userId);
    if (!to) return false;
    const spoken = spokenResult(text);
    const res = await http_("https://api.vapi.ai/call", {
      method: "POST",
      headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        phoneNumberId: opts.phoneNumberId,
        customer: { number: to },
        assistant: {
          name: "Chore result",
          firstMessage: spoken,
          ...TURN_TAKING,
          maxDurationSeconds: 90,
          model: {
            provider: voiceProvider(),
            model: modelFor("voice"),
            temperature: 0,
            messages: [
              {
                role: "system",
                content: `You called to report one result and you already said the short version. The full result is: "${text.replace(/\s+/g, " ").slice(0, 900)}". If the caller starts talking while you speak, stop at once and listen. Answer questions about the result from that text, in one or two sentences. You cannot start, change or approve anything on this call. When they have nothing else, say goodbye and end the call.`,
              },
            ],
            tools: [{ type: "endCall" }],
          },
        },
      }),
    });
    if (!res.ok) console.error(`[vapi] could not place the result call: HTTP ${res.status}`);
    return res.ok;
  }

  return { confirmer, serve, handleWebhook, announce };
}
