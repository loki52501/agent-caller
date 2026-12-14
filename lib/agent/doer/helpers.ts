// Helpers: the doer hands out small look-ups to other AI agents that work at the same time.
// Each helper is its own model loop with its own browser and the doer's read-and-navigate tools. It observes,
// decides, acts and reports back; the doer reads the reports and decides what to do next.
// A helper cannot commit anything: it has no payment, login, card, ask or finish tool, its clicks go through the same
// click guard as the doer's, and its gate refuses every payment. It does not use the user's saved sign-ins.
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { helperModel } from "../../llm";
import { antiBot, notte, stopSession } from "../../notte";
import { observe as traced } from "../../tracing";
import type { DoerCtx } from "./tools";

export const MAX_HELPERS = 4;
const HELPER_STEPS = Math.max(4, Number(process.env.HELPER_MAX_STEPS || 12));
const ALLOWED = ["observe", "goto", "click", "fill", "select", "scroll", "press", "back", "click_at", "wait_for", "pick_date", "act", "reinforce", "find_seats", "find_pages", "web_search"] as const;

export type HelperTask = { name: string; task: string; startUrl?: string };
export type HelperReport = { name: string; answer: string; pageUrl?: string; steps: number; ok: boolean };
type ToolSet = Record<string, { execute?: unknown }>;

const SYSTEM = `You are a helper agent with your own browser. Another agent gave you one small look-up and is waiting for your report.
Work as a loop: observe the page, decide, act, observe again. Be quick: you have about ${HELPER_STEPS} steps.
You only look things up. You cannot pay, book, register, sign in or submit anything, and you must not try.
On a seat map, call find_seats: it reads the whole map at once.
When you have the answer, call report with the facts exactly as the page showed them (names, times, prices, seat labels, how many are free) and the page address. If something blocked you, call report and say what.`;

/** Runs the helpers side by side and returns one report each. `build` makes the doer's tools for a helper's own context. */
export async function runHelpers(parent: DoerCtx, tasks: HelperTask[], build: (ctx: DoerCtx) => ToolSet, deps: { generate?: typeof generateText; start?: () => Promise<{ sessionId: string }>; stop?: (id: string) => Promise<unknown> } = {}): Promise<HelperReport[]> {
  const start = deps.start ?? (async () => ({ sessionId: (await notte().sessions.start({ ...antiBot(), viewport_width: 1280, viewport_height: 800, idle_timeout_minutes: 3, max_duration_minutes: 6, tags: { purpose: "helper" } })).session_id }));
  const stop = deps.stop ?? stopSession;
  return Promise.all(
    tasks.slice(0, MAX_HELPERS).map((t) =>
      traced({ name: `helper.${t.name.replace(/[^\w.-]+/g, "_").slice(0, 40)}`, type: "agent" }, async (): Promise<HelperReport> => {
        let sessionId: string | undefined;
        let steps = 0;
        try {
          ({ sessionId } = await start());
          // The helper's own context: its own browser and page state, nothing approved, no saved sign-ins.
          const ctx: DoerCtx = { ...parent, sessionId, elements: new Map(), fresh: false, notes: undefined, actions: [], sites: new Set(), searches: 0, intent: undefined, approval: undefined, decision: undefined, finished: undefined, oneTap: undefined, userVault: undefined, pushedBack: true, loginRefused: undefined };
          const all = build(ctx);
          let report: { answer: string; pageUrl?: string } | undefined;
          const tools = {
            ...Object.fromEntries(ALLOWED.filter((k) => all[k]).map((k) => [k, all[k]])),
            report: tool({
              description: "Give your answer to the agent that asked, and stop.",
              inputSchema: z.object({ answer: z.string().describe("The facts you found, or what blocked you"), page_url: z.string().optional() }),
              execute: async ({ answer, page_url }: { answer: string; page_url?: string }) => {
                report = { answer: answer.slice(0, 1500), ...(page_url ? { pageUrl: page_url } : {}) };
                return { ok: true };
              },
            }),
          };
          const r = await (deps.generate ?? generateText)({
            model: helperModel(),
            system: SYSTEM,
            prompt: `${t.task}${t.startUrl ? `\nStart at: ${t.startUrl}` : ""}`,
            tools: tools as never,
            stopWhen: [stepCountIs(HELPER_STEPS), () => report !== undefined],
          } as never);
          steps = r.steps?.length ?? 0;
          const done = report as { answer: string; pageUrl?: string } | undefined;
          return done ? { name: t.name, ...done, steps, ok: true } : { name: t.name, answer: (r.text || "The helper ran out of steps before it could report.").slice(0, 1500), steps, ok: false };
        } catch (e) {
          return { name: t.name, answer: `The helper failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), steps, ok: false };
        } finally {
          if (sessionId) await stop(sessionId).catch(() => undefined);
        }
      }),
    ),
  );
}
