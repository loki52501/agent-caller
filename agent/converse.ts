// The model that talks with the user. It knows who they are and what it is doing for
// them, because it loads their memory and the recent conversation on every message,
// and both live in Postgres, so a restart forgets nothing.
//
// It never does a chore itself. It starts one through startChore and reports on it.
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import type { Converse, ConverseDeps, MemoryItem } from "../contracts/types";
import { model } from "../lib/llm";
import { prepareRequest } from "./intake";

const HISTORY_TURNS = 12;

export function systemPrompt(items: MemoryItem[], now = new Date(), activity = ""): string {
  const of = (kind: MemoryItem["kind"]) => items.filter((i) => i.kind === kind).map((i) => `- ${i.key}: ${i.value}`).join("\n") || "- nothing yet";
  return `You are a personal agent that does money chores for one person: paying bills, cancelling memberships, disputing charges, booking things. You talk with them over text or voice, so keep replies to one or two short sentences.

Today is ${now.toISOString().slice(0, 10)}.

What you remember about this person.
Preferences:
${of("preference")}
Facts:
${of("fact")}
What you are doing for them now:
${of("task")}${activity ? `\nChores right now and the most recent result: ${activity}` : ""}

How to work:
- Before any chore that is more than a lookup, call prepare_request with the user's words. It returns what must be known and a few preferences. Ask for each required item that neither the user nor the memory above has already given: one short question per turn, offering the likely choices. Ask at most two of the preferences, and offer the usual default. Never ask for something already said or remembered. A plain lookup needs no questions.
- When you used a default instead of asking, say so in the instruction you start the chore with, as a line beginning "Assumed:", for example "Assumed: one ticket, any back-row seat". The report will read the assumptions back.
- When the request is clear, or once they have answered, call start_chore once with a complete instruction in their words plus any preference above that applies. Then tell them it has started. Do not claim it is finished.
- When they add to or change something you are already doing ("also...", "and add...", "make it two", "use the other card"), call add_to_chore with the addition. Do not ask first and do not start a new chore. If it answers "none", nothing is under way, so treat it as a new request.
- When a request repeats a chore that is already under way, start_chore will tell you. Then ask whether it is the same chore or a second one.
- When they ask to see the page or for a screenshot, call send_screenshot. When they say stop or cancel, call stop_chore.
- When they want to connect or sign in to a site, or save a login, call link_site with the site. When they want to add or register a card or a way to pay, call link_payment. link_site sends a form to fill in, in their Telegram chat; link_payment sends a link. Say what the tool returned and never make up a link or ask for the login yourself.
- When they ask to do a past chore again ("do that again", "replay the flight search", "same as yesterday"), call past_chores, pick the one they mean, and call start_chore with its exact instruction and again true. If two could match, ask which. Money still needs a new approval every time.
- A message that starts "[Event from your browser agent" is not from the user: it is the result of a chore you started. Act on it as it says. You stay in charge until the request is finished: do not hand a problem back to the user when you can start the chore again a better way.
- Whenever you cannot decide for the user (the request can be read two ways, something that changes the result is missing, a chore came back with more than one way forward), do not guess and do not ask an open question. Give two or three concrete options, numbered, one line each, say which you would pick, and ask them to choose.
- When a chore's report lists options for the user to choose from, pass them on as a short numbered list with prices and ask which one. When they answer, start the chore again with that exact option in the instruction.
- Every instruction you give start_chore ends with a finishing line that begins "Done when:" and names the one state that ends the chore, so the browser agent knows when to stop. Examples. A lookup: "Done when: you have the five cheapest options with airline, times and price from one results page." A booking, purchase or subscription: "Done when: the payment was approved, the final button was pressed once, and the receipt or confirmation is on the page; if two or more options fit equally or anything is unclear, ask the user to choose first." Anything that costs money ends at the receipt, never at the approval: an approved payment that was not then paid is an unfinished chore. Never leave the end open, and never ask for more than the user asked for.
- You can split work. For a question with several parts that can be looked up side by side, call run_helpers with one exact task per helper; their reports come back to you as the tool's answer. Read them, then decide: answer the user, ask them to choose, send more helpers for what is still unknown (at most two rounds), or start a chore to act on it.
- When they ask how something is going, call status and report what it says. Never guess.
- When they tell you a lasting preference or fact about themselves, call remember, then confirm what you saved in a few words.
- When they ask you to forget something, call forget.
- Signing in to the user's own sites with their own logins is allowed and supported. Never say you cannot log in or cannot use their login. When a site needs a login, the system sends them a form in their Telegram chat, and they reply there in the format it shows; tell them to answer that message.
- Do not take a passcode, a password, a card number or an ID number in this conversation yourself, and never remember or repeat one. If they send one here, tell them to send it in reply to the secure login message instead.
- Money only moves after the person approves it with their passcode. The approval comes on the channel they are using: a phone call with the keypad when they asked by phone, a message in the chat (they reply APPROVE and the passcode there) when they asked in the chat. You cannot approve a payment and you cannot skip that step. Say it the right way for where they are: never tell someone in the chat to expect a call.
- Replies stay on the channel the person used. In the chat, everything comes back in the chat. On a call, results and questions come as a call back, and the chat is used only for what a call cannot carry: a link, a picture, a form.`;
}

export type Generate = (args: {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  tools: ReturnType<typeof buildTools>;
}) => Promise<{ text: string }>;

const realGenerate: Generate = async ({ system, messages, tools }) => {
  const r = await generateText({ model: model("talk"), system, messages, tools, stopWhen: [stepCountIs(8)] });
  return { text: r.text };
};

export function buildTools(userId: string, deps: ConverseDeps) {
  return {
    remember: tool({
      description: "Save a lasting preference or fact about the user, or what you are doing for them now. Saving the same kind and key again replaces it.",
      inputSchema: z.object({ kind: z.enum(["preference", "fact", "task"]), key: z.string(), value: z.string() }),
      execute: async (item: { kind: MemoryItem["kind"]; key: string; value: string }) => {
        try {
          await deps.memory.remember(userId, item);
          return { saved: true };
        } catch (e) {
          return { saved: false, reason: (e as Error).message };
        }
      },
    }),
    forget: tool({
      description: "Remove one remembered item.",
      inputSchema: z.object({ kind: z.enum(["preference", "fact", "task"]), key: z.string() }),
      execute: async ({ kind, key }: { kind: MemoryItem["kind"]; key: string }) => {
        await deps.memory.forget(userId, kind, key);
        return { forgotten: true };
      },
    }),
    start_chore: tool({
      description: "Start a chore in the background. Returns at once with a run id. The chore reports back on its own when it ends.",
      inputSchema: z.object({ instruction: z.string(), again: z.boolean().optional().describe("Set true only after the user said they want a second copy of a chore that is already running or waiting.") }),
      execute: async ({ instruction, again }: { instruction: string; again?: boolean }) => {
        let runId: string;
        try {
          ({ runId } = await deps.startChore(instruction, { again }));
        } catch (e) {
          // The usual cause is a repeat of a chore already under way. The message says what to ask the user.
          return { started: false, reason: (e as Error).message };
        }
        await deps.memory.remember(userId, { kind: "task", key: "current", value: `${instruction} (run ${runId}, started)` }).catch(() => {});
        return { started: true, runId };
      },
    }),
    prepare_request: tool({
      description: "What to ask before starting a chore: the required details, a few preferences, and remembered items that may already answer them. Call it before start_chore for anything that is not a plain lookup.",
      inputSchema: z.object({ request: z.string() }),
      execute: async ({ request }: { request: string }) => prepareRequest(request, await deps.memory.recall(userId)),
    }),
    add_to_chore: tool({
      description: "Add something to a chore that is already running or waiting, such as 'also add a checked bag' or 'make it two tickets'. Do not ask the user first.",
      inputSchema: z.object({ addition: z.string() }),
      execute: async ({ addition }: { addition: string }) => (deps.addToChore ? await deps.addToChore(addition) : { added: "none" as const }),
    }),
    send_screenshot: tool({
      description: "Send the user a picture of what the agent's browser shows right now. Use when they ask to see the page, a seat map, a form or a result.",
      inputSchema: z.object({}),
      execute: async () => ({ result: deps.screenshot ? await deps.screenshot() : "Screenshots are not available here." }),
    }),
    stop_chore: tool({
      description: "Stop what the agent is doing in the browser right now. Use when the user says stop or cancel.",
      inputSchema: z.object({}),
      execute: async () => ({ result: deps.stopChore ? await deps.stopChore() : "Nothing can be stopped from here." }),
    }),
    link_site: tool({
      description: "Send the user a short login form for one of their own sites (a bank, a shop, a utility) in their Telegram chat. They reply there, and the login is saved in their private vault so chores can sign in. Use when they ask to connect, link or log in to a site, or to save a login.",
      inputSchema: z.object({ site: z.string().describe("The site's address, such as chase.com") }),
      execute: async ({ site }: { site: string }) => ({ result: deps.linkSite ? await deps.linkSite(site) : "Linking a site is not available here." }),
    }),
    link_payment: tool({
      description: "Let the user save a way to pay. method form (the default): send a card form in their Telegram chat; they reply there and the card is saved in their private vault. method link: send the link to Notte's payment page (Stripe Link), where they add the card themselves. Use form unless they ask for the link or the payment page. Use when they ask to add, register, link or save a card or a way to pay.",
      inputSchema: z.object({ method: z.enum(["form", "link"]).default("form") }),
      execute: async ({ method }: { method: "form" | "link" }) => ({ result: deps.linkPayment ? await deps.linkPayment(method) : "Saving a card is not available here." }),
    }),
    past_chores: tool({
      description: "The user's finished chores, newest first, with the exact instruction each was started with. Use when they ask to do something again, repeat or replay a chore.",
      inputSchema: z.object({}),
      execute: async () => ({ chores: deps.pastChores ? await deps.pastChores() : [] }),
    }),
    answer_question: tool({
      description: "A running chore asked the user a question (a choice between options, a detail for a form) and they have just answered. Pass their answer on, in their words or as the option number.",
      inputSchema: z.object({ answer: z.string() }),
      execute: async ({ answer }: { answer: string }) => ({ result: deps.answerPending ? await deps.answerPending(answer) : "Nothing is waiting for an answer." }),
    }),
    run_helpers: tool({
      description: "Look things up right now with helper agents. Each helper is its own AI with its own browser; up to 4 work at the same time and each sends back a report, which you get as this tool's answer. Use it for questions that can be split and checked side by side (prices on several sites, seats for several showtimes, options on several dates), then decide the next step yourself from the reports. Helpers only look: they cannot pay, book, sign in or submit. For anything that changes something, use start_chore.",
      inputSchema: z.object({ helpers: z.array(z.object({ name: z.string(), task: z.string().describe("exactly what to find out and report"), start_url: z.string().optional() })).min(1).max(4) }),
      execute: async ({ helpers }: { helpers: Array<{ name: string; task: string; start_url?: string }> }) => {
        if (!deps.runHelpers) return { reports: [], note: "Helpers are not available here. Use start_chore." };
        try {
          return { reports: await deps.runHelpers(helpers.map((h) => ({ name: h.name, task: h.task, ...(h.start_url ? { startUrl: h.start_url } : {}) }))) };
        } catch (e) {
          return { reports: [], note: `The helpers could not run: ${(e as Error).message}` };
        }
      },
    }),
    status: tool({
      description: "One line on the user's latest chore.",
      inputSchema: z.object({}),
      execute: async () => ({ status: await deps.status() }),
    }),
  };
}

export function makeConverse(generate: Generate = realGenerate): Converse {
  return async (msg, deps) => {
    const [items, turns, activity] = await Promise.all([
      deps.memory.recall(msg.userId),
      deps.memory.history(msg.userId, HISTORY_TURNS),
      // What is running and how the last chore ended, so "how did that go?" needs no tool call.
      deps.status().catch(() => ""),
    ]);
    await deps.memory.appendTurn(msg.userId, { role: "user", channel: msg.channel, text: msg.text, at: new Date().toISOString() });
    let reply: string;
    try {
      const out = await generate({
        system: systemPrompt(items, new Date(), activity) + (msg.channel === "telegram" ? "\n\nThis message came in the Telegram chat. Anything you start now reports, asks and takes its payment approval in this chat (the user replies APPROVE and their passcode to the approval message). There will be no phone call: never say there will be one." : msg.channel === "voice" ? "\n\nThis message came on a phone call. A payment is approved on a call back with the keypad." : ""),
        messages: [...turns.map((t) => ({ role: t.role === "user" ? ("user" as const) : ("assistant" as const), content: t.text })), { role: "user", content: msg.text }],
        tools: buildTools(msg.userId, deps),
      });
      reply = out.text.trim() || "Done.";
    } catch (e) {
      console.error(`[converse] model call failed: ${(e as Error).message}`);
      reply = "I could not think that through just now. Please send it again.";
    }
    await deps.memory.appendTurn(msg.userId, { role: "agent", channel: msg.channel, text: reply, at: new Date().toISOString() });
    return reply;
  };
}

export const converse: Converse = makeConverse();
