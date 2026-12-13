// The phone as a channel. When the user calls the agent's number, Vapi asks this server which
// assistant should answer (an "assistant-request"). We answer with an assistant built for that
// caller: it knows what the agent remembers about them and has the same tools as the chat model.
//
// Caller ID can be faked, so a call can start chores and ask questions but can never pay:
// any payment still triggers the approval call back to the registered phone, with the passcode.
import { randomBytes } from "node:crypto";
import { buildTools, systemPrompt } from "../agent/converse";
import type { ConverseDeps } from "../contracts/types";

export type VapiInboundOptions = {
  publicBaseUrl: string;
  /** Registered phone number -> user id. */
  userForNumber: (number: string) => string | undefined;
  nameOf?: (userId: string) => string;
  depsFor: (userId: string) => ConverseDeps;
  /** Extra tools for the voice model, each a plain async function returning text. */
  extraTools?: Record<string, { description: string; run: (userId: string) => Promise<string> }>;
};

type ToolCall = { id: string; function?: { name?: string; arguments?: unknown } };

export function createVapiInbound(opts: VapiInboundOptions) {
  const calls = new Map<string, string>(); // one-time token -> user id
  const base = opts.publicBaseUrl.replace(/\/$/, "");

  async function assistantFor(userId: string) {
    const token = randomBytes(18).toString("hex");
    calls.set(token, userId);
    setTimeout(() => calls.delete(token), 30 * 60 * 1000).unref();
    const deps = opts.depsFor(userId);
    const [items, activity] = await Promise.all([deps.memory.recall(userId), deps.status().catch(() => "")]);
    const server = { url: `${base}/api/vapi/tool?token=${token}` };
    const fn = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
      type: "function",
      function: { name, description, parameters: { type: "object", properties, required } },
      server,
    });
    const kind = { type: "string", enum: ["preference", "fact", "task"] };
    return {
      name: "Personal agent",
      firstMessage: `Hi${opts.nameOf ? ` ${opts.nameOf(userId)}` : ""}, this is your agent. What do you need?`,
      maxDurationSeconds: 300,
      model: {
        provider: "openai",
        model: "gpt-4.1",
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `${systemPrompt(items, new Date(), activity)}\n\nYou are on a phone call. Speak in short sentences. Never read out a passcode, password or card number, and never ask for one on this call. When you start a chore, tell the caller you will call them back to approve the payment and again when it is finished. When they ask what is due, call due_bills.`,
          },
        ],
        tools: [
          fn("start_chore", "Start a chore in the background. The caller is called back to approve any payment.", { instruction: { type: "string" }, again: { type: "boolean", description: "True only after the caller said they want a second copy of a chore already under way." } }, ["instruction"]),
          fn("prepare_request", "What to ask before starting a chore. Call it before start_chore for anything that is not a plain lookup.", { request: { type: "string" } }, ["request"]),
          fn("add_to_chore", "Add something to a chore already under way. Do not ask the caller first.", { addition: { type: "string" } }, ["addition"]),
          fn("status", "One line on the caller's chores."),
          fn("remember", "Save a lasting preference or fact about the caller.", { kind, key: { type: "string" }, value: { type: "string" } }, ["kind", "key", "value"]),
          fn("forget", "Remove one remembered item.", { kind, key: { type: "string" } }, ["kind", "key"]),
          ...Object.entries(opts.extraTools ?? {}).map(([name, t]) => fn(name, t.description)),
          { type: "endCall" },
        ],
      },
    };
  }

  /** Handles the two inbound webhooks. Returns undefined for paths that are not ours. */
  async function handle(path: string, query: URLSearchParams, body: unknown): Promise<{ status: number; json: unknown } | undefined> {
    const msg = (body as { message?: { type?: string; call?: { customer?: { number?: string } }; toolCallList?: ToolCall[] } })?.message;
    if (path === "/api/vapi/inbound") {
      if (msg?.type !== "assistant-request") return { status: 200, json: {} };
      const userId = opts.userForNumber(msg.call?.customer?.number ?? "");
      if (!userId) return { status: 200, json: { error: "This number is not set up for this agent." } };
      return { status: 200, json: { assistant: await assistantFor(userId) } };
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
