// The doer's entry point. It drives the browser up to the pay form, hands the payment to the injected gate,
// and clicks submit only if the gate approved exactly this payment.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { generateText, stepCountIs } from "ai";
import { config } from "../../config";
import { model } from "../../llm";
import { antiBot, embedUrl, notte, stopSession } from "../../notte";
import { loadIdentity, userVault, type NotteIdentity } from "../../notte-identity";
import { flushTraces, getCurrentTraceId, initTracing, observe, updateCurrentTrace } from "../../tracing";
import type { GateDecision, PaymentIntent, Report, RunChore, Step } from "../../trust/contracts";
import { credentialBroker, hasCredentialChannel, sendToUser } from "../../trust/credentials/channel";
import { emptyMask } from "../../trust/credentials/mask";
import { runGate } from "../gatekeeper/decide";
import { modelObjector } from "../gatekeeper/objector";
import { modelClickJudge } from "../gatekeeper/click-judge";
import { pageSnapshot } from "../gatekeeper/snapshot";
import { isBindable } from "../../trust/confirmers/chat";
import { chatPoster } from "./chat";
import { siteUrlsFrom } from "./login";
import { postToKai } from "./chat";
import { reviewCompletion } from "./review";
import { mistakeReport, retryPrompt, shouldRetry, submittedActions, tapSteps } from "./mistakes";
import { doerSystem } from "./prompt";
import { withComposed } from "./composed";
import { sendScreenshot } from "./user-tools";
import { buildDoerTools, type DoerCtx, type Vault } from "./tools";

const MAX_STEPS = 100;
// A live chore gets a smaller budget than a benchmark run: 40 tool calls, one attempt. finish ends it; when the
// budget runs out first, the run ends with what it has and the talking model decides whether to try another way.
const maxSteps = (mode: string) => (mode === "bench" ? MAX_STEPS : Math.max(8, Number(process.env.DOER_MAX_STEPS || 40)));
const maxAttempts = (mode: string) => (mode === "bench" ? 3 : Math.max(1, Number(process.env.DOER_MAX_ATTEMPTS || 1)));
const APPROVED: GateDecision["state"][] = ["approved", "submitted", "receipt_ok", "receipt_mismatch"];

const keepOpenMs = () => Math.max(0, Number(process.env.KEEP_BROWSER_SECONDS ?? 0)) * 1000; // off unless the long-running agent turns it on
const lingering = new Map<string, { userId: string; timer: ReturnType<typeof setTimeout> }>();
function linger(userId: string, sessionId: string) {
  const timer = setTimeout(() => { lingering.delete(sessionId); void stopSession(sessionId); }, keepOpenMs());
  timer.unref?.();
  lingering.set(sessionId, { userId, timer });
}
/** Closes the browsers a user's finished chores left open. Resolves once their sign-ins are saved. */
export async function closeLingering(userId: string): Promise<void> {
  for (const [sessionId, l] of [...lingering]) {
    if (l.userId !== userId) continue;
    clearTimeout(l.timer);
    lingering.delete(sessionId);
    await stopSession(sessionId);
  }
}

export const runChore: RunChore = async (req, deps) => {
  initTracing();
  const attemptSteps: Step[] = [];
  const store = tapSteps(deps.store, attemptSteps);
  const read = (f: string) => readFile(path.join(req.workspaceDir, f), "utf8");
  // Live runs use the user's own Notte identity; the benchmark keeps vault.json and a fresh browser (DOER_LIVE_IDENTITY=1 turns it on for a script).
  const live = req.mode === "live" || process.env.DOER_LIVE_IDENTITY === "1";
  const [rules, sites, vaultRaw, lessons, identity] = await Promise.all([
    read("RULES.md"), read("SITES.md"), read("vault.json").catch(() => '{"sites":{}}'), store.lessonsFor(req.userId),
    live ? loadIdentity(req.userId) : Promise.resolve<NotteIdentity>({}),
  ]);
  const vault = JSON.parse(vaultRaw) as Vault;

  return observe({ name: "chore.doer", type: "agent", userId: req.userId, sessionId: req.runId }, async () => {
    // persist: true so cookies from this run's logins are saved for the next one (docs: persist refreshes the saved login).
    if (live) await closeLingering(req.userId);
    const s = await notte().sessions.start({
      viewport_width: 1280, viewport_height: 800, idle_timeout_minutes: live ? 10 : 5, max_duration_minutes: live ? 30 : 20, tags: { purpose: "doer" },
      // A live run may hand the user the page to type their own card; a saved replay would keep it. Live View still works.
      record_session: req.mode === "bench",
      // Real sites only: the benchmark world is a test site behind a tunnel and needs no bot handling.
      ...(live ? antiBot() : {}),
      ...(identity.profileId && process.env.DOER_NO_PROFILE !== "1" ? { profile: { id: identity.profileId, persist: true } } : {}),
      ...(identity.vaultId ? { vault_id: identity.vaultId } : {}),
    });
    const sessionId = s.session_id;
    await recordViewer(store, req.runId, s.viewer_url);
    updateCurrentTrace({ metadata: { notteSessionId: sessionId, traceId: getCurrentTraceId() } });
    const mask = { ...emptyMask(), selectors: () => credentialBroker().maskSelectors(req.runId) };
    const ctx: DoerCtx = { req, sessionId, store, elements: new Map(), vault, mask, siteUrls: siteUrlsFrom(sites), ...(s.viewer_url ? { viewerUrl: embedUrl(s.viewer_url) } : {}), ...(identity.personaId ? { personaId: identity.personaId } : {}), ...(identity.vaultId ? { userVault: userVault(identity.vaultId) } : {}) };
    // Live: Notte's card-spend approval link goes straight to the user's chat, built by code; the model never sees it.
    if (req.mode !== "bench" && hasCredentialChannel())
      ctx.sendApprovalLink = (url) => sendToUser(req.userId, `To finish the card payment${ctx.intent ? ` of $${(ctx.intent.amountCents / 100).toFixed(2)} to ${ctx.intent.payee}` : ""} you already approved by phone, confirm it here: ${url}`);
    const chat = req.mode === "bench" && isBindable(deps.confirmer);
    if (req.mode === "bench" && isBindable(deps.confirmer)) deps.confirmer.bind(chatPoster(ctx), store);
    const gate = (intent: PaymentIntent) =>
      runGate(intent, {
        store, confirmer: deps.confirmer, limits: config.trust, ...(chat ? { method: "chat" as const } : {}),
        snapshot: () => pageSnapshot(sessionId, mask),
        objector: modelObjector(req.instruction, rules, store),
      });
    // Bench (or DOER_REVIEW=1): an independent completion check may send the doer back once before it reports.
    if (req.mode === "bench" || process.env.DOER_REVIEW === "1")
      ctx.review = (claim) => reviewCompletion({ instruction: req.instruction, rules, notes: ctx.notes ?? [], actions: ctx.actions ?? [], ...claim });
    if (req.mode !== "bench" && process.env.CLICK_JUDGE !== "off") ctx.judgeClick = modelClickJudge;
    if (deps.signal) ctx.cancelled = () => deps.signal!.aborted;
    const system = doerSystem({ rules, sites, lessons, mode: req.mode, ...(typeof (vault as { owner?: unknown }).owner === "string" ? { owner: (vault as { owner?: string }).owner } : {}) });
    let report: Report | undefined;
    const finalShot = (caption: string) => sendScreenshot(ctx, caption);
    let prompt = req.instruction;
    const done: string[] = [];
    try {
      for (let attempt = 1; ; attempt++) {
        attemptSteps.length = 0;
        ctx.finished = undefined;
        ctx.fresh = false;
        ctx.reported = false;
        let error: string | undefined;
        try {
          await generateText({
            model: model(),
            system,
            // Every step sees the notes so far (browser-use and Magentic-One re-show the plan and facts each step),
            // and a warning when the step budget is nearly spent.
            prepareStep: ({ stepNumber }) => ({ system: system + (req.mode === "bench" ? "" : `\n\nToday is ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "America/Los_Angeles" })} (Pacific). A date with no year means the next time that date comes.`) + stepContext(ctx.notes, stepNumber, maxSteps(req.mode)) }),
            prompt,
            // Live: plus the tools the toolsmith composed from these (tools/composed). Bench runs keep the fixed set.
            tools: req.mode === "bench" ? buildDoerTools(ctx, gate) : await withComposed(buildDoerTools(ctx, gate), ctx),
            stopWhen: [stepCountIs(maxSteps(req.mode)), () => ctx.finished !== undefined, () => ctx.loginRefused !== undefined],
            ...(deps.signal ? { abortSignal: deps.signal } : {}),
            onStepFinish: async (st) => {
              if (st.text) await store.recordStep({ runId: req.runId, kind: "reasoning", persona: "doer", output: st.text });
            },
          });
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        report = await buildReport(ctx, error);
        if (deps.signal?.aborted || attempt >= maxAttempts(req.mode) || !shouldRetry(report, attempt, ctx.committed === true || Boolean(await store.findReceipt(req.runId)))) {
          if (attempt > 1) report = { ...report, summary: `${report.summary} (after ${attempt} attempts)` };
          break;
        }
        const mistakes = mistakeReport(attemptSteps, report);
        await store.recordStep({ runId: req.runId, kind: "reasoning", persona: "doer", tool: "retry", input: { failedAttempt: attempt }, output: { mistakes } });
        done.push(...submittedActions(attemptSteps));
        prompt = retryPrompt(req.instruction, attempt + 1, mistakes, done) + (ctx.notes?.length ? `\n\nYour notes from earlier attempts:\n${ctx.notes.join("\n")}` : "");
      }
      // Bench: Kai must always get a final report, also when the run stops early (needs_user, refused, a crash).
      if (req.mode === "bench" && report && !ctx.reportedOnce)
        await postToKai(ctx, report.summary.slice(0, 1500)).catch(() => undefined);
    } finally {
      // Live: the browser closes now, so send the user a last picture of where the chore ended.
      if (req.mode !== "bench" && process.env.FINAL_SCREENSHOT !== "off" && finalShot)
        await finalShot(`Where I finished: ${(report?.summary ?? "the chore stopped early").slice(0, 150)}`).catch(() => undefined);
      // Live: keep the browser open for a few minutes after the chore, so the user can still look at it or ask for a
      // picture. It closes on the timer, or as soon as the same user starts another chore (closing is what saves the
      // sign-ins to their profile, so the next browser must not open before this one has closed).
      if (live && keepOpenMs() > 0) linger(req.userId, sessionId);
      else await stopSession(sessionId);
      await flushTraces();
    }
    return report!;
  });
};

/** What is added to the system prompt at each step: the doer's notes, and near the step limit a warning to wrap up. */
export function stepContext(notes: string[] | undefined, stepNumber: number, max = MAX_STEPS): string {
  const n = notes?.length ? `\n\nYour notes so far (written with note):\n${notes.join("\n")}` : "";
  const left = max - stepNumber;
  const budget = stepNumber >= max * 0.75 ? `\n\nYou have about ${left} steps left. Stop exploring: do the remaining required submissions now, then call finish with an honest summary of what is done and what is left. The run is cut off when the steps run out.` : "";
  return n + budget;
}

/** "Assumed:" lines the talking model put in the instruction, repeated in the report so the user can correct them. */
function withAssumptions(instruction: string, report: Report): Report {
  const assumed = [...instruction.matchAll(/^\s*Assumed:\s*(.+)$/gim)].map((m) => m[1].trim()).filter((a) => !report.summary.includes(a));
  return assumed.length ? { ...report, summary: `${report.summary} I assumed: ${assumed.join("; ")}. Tell me if any of that is wrong.` } : report;
}

type ViewerStore = { setViewer?(runId: string, v: { liveUrl?: string; replayUrl?: string }): Promise<void> };

/**
 * Give the monitoring console a view-only live view of the doer's browser. interactive=0 is required: Notte's viewer allows input after one click when the flag is left out (docs.notte.cc/docs/llms-full/embed.txt).
 * Optional on the store; a failure never stops the chore.
 */
async function recordViewer(store: unknown, runId: string, viewerUrl: string | null | undefined): Promise<void> {
  const setViewer = (store as ViewerStore).setViewer;
  if (!viewerUrl || typeof setViewer !== "function") return;
  const liveUrl = `${viewerUrl}${viewerUrl.includes("?") ? "&" : "?"}mode=embed-minimal&interactive=0`;
  await setViewer.call(store, runId, { liveUrl }).catch(() => {});
}

/** Starts the report of a run that pressed pay and could not confirm it. The agent never retries such a run by itself. */
export const PAID_UNVERIFIED = "This payment may already have gone through.";

export async function buildReport(ctx: DoerCtx, error?: string): Promise<Report> {
  return withAssumptions(ctx.req.instruction, await reportFor(ctx, error));
}

async function reportFor(ctx: DoerCtx, error?: string): Promise<Report> {
  const { req, intent, decision, finished } = ctx;
  const receipt = await ctx.store.findReceipt(req.runId);
  const base = { runId: req.runId, ruleChecks: finished?.ruleChecks ?? [], ...(decision ? { gate: ctx.receiptState ? { ...decision, state: ctx.receiptState } : decision } : {}) };
  const capDecision = intent
    ? {
        capCents: config.trust.maxPerPaymentUsd * 100,
        spentTodayCents: await ctx.store.spentTodayCents(req.userId),
        requestedCents: intent.amountCents,
        allowed: decision?.state !== "refused_policy",
      }
    : undefined;
  const common = { ...base, ...(capDecision ? { capDecision } : {}) };

  if (receipt && ctx.receiptState === "receipt_ok")
    return { ...common, status: "done", summary: finished?.summary ?? `Paid ${receipt.payee}, receipt ${receipt.receiptId}.`, payment: receipt };
  if (decision && !APPROVED.includes(decision.state))
    return { ...common, status: "refused", summary: `${finished?.summary ?? "The gate refused the payment."} (gate: ${decision.state}: ${decision.reasons.join(" ")})` };
  if (ctx.loginRefused) return { ...common, status: "needs_user", summary: `The login could not be filled in (${ctx.loginRefused}). Kai needs to sign in or try again.` };
  // Cut off after an approved pay click and before the receipt was read: the money may have moved. Never a plain
  // failure, and never something to try again blindly.
  // The final button was pressed after approval and no receipt was verified: the money may have moved. This holds
  // however the run ended (cut off, an error, or the doer saying done), and such a run is never a plain failure.
  if (ctx.committed && intent && ctx.receiptState !== "receipt_ok")
    return { ...common, status: "needs_user", maybePaid: true, summary: `${PAID_UNVERIFIED} I pressed the final button for $${(intent.amountCents / 100).toFixed(2)} to ${intent.payee} after it was approved, but I could not verify a receipt${error ? ` (${error.slice(0, 160)})` : ""}. Check with ${intent.payee} or your statement before anything is paid again.${finished?.summary ? ` My notes: ${finished.summary.slice(0, 400)}` : ""}`, ...(receipt ? { payment: receipt } : {}) };
  if (error || !finished) return { ...common, status: "failed", summary: error ?? "Stopped without finishing." };
  // A chore that never proposed a payment (a booking, a form) has no receipt to verify; one that proposed or paid does.
  const unverified = finished.status === "done" && Boolean(intent || receipt);
  return { ...common, status: unverified ? "failed" : finished.status, summary: unverified ? `Claimed done without a verified receipt. ${finished.summary}` : finished.summary, ...(receipt ? { payment: receipt } : {}) };
}
