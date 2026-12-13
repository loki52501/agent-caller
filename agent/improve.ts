// The reinforce step, as its own abstraction around any chore runner.
//
//   run -> look at what happened -> if it failed, say exactly what the mistake was
//       -> run again with that mistake in front of the agent -> stop after a few tries
//
// The mistake reaches the next attempt through Store.lessonsFor, so the chore runner
// itself needs no change. It is also saved as a suggestion, so the offline loop
// (evals/reinforce.mjs) can decide whether it becomes a lasting lesson.
import type { ChoreDeps, ChoreRequest, Report, RunChore, Step, Store } from "../contracts/types";

export type Mistake = { attempt: number; what: string; evidence: string[] };

export type ImprovementPlan = {
  attempts: Array<{ runId: string; status: Report["status"]; summary: string }>;
  mistakes: Mistake[];
  final: Report;
};

export type ImproveOptions = {
  maxAttempts?: number;
  /** Steps of one run, for evidence. Optional: without it the report alone is used. */
  stepsOf?: (runId: string) => Promise<Step[]>;
  /** Called with each mistake, for the offline loop. */
  onMistake?: (m: Mistake, req: ChoreRequest) => Promise<void>;
};

/** A refusal is the gate or a rule doing its job, and waiting on the user is not a failure. Only "failed" is retried. */
const retryable = (r: Report) => r.status === "failed";

export function describeMistake(attempt: number, report: Report, steps: Step[]): Mistake {
  const evidence: string[] = [];
  for (const c of report.ruleChecks) if (!c.ok) evidence.push(`rule not kept: ${c.rule} (${c.evidence})`);
  for (const s of steps) {
    if (s.kind === "verify" && s.verified === false) evidence.push(`check failed after ${s.tool ?? "a step"}: ${short(s.output)}`);
  }
  if (report.gate && report.gate.state.startsWith("refused")) evidence.push(`gate ${report.gate.state}: ${report.gate.reasons.join("; ")}`);
  return { attempt, what: report.summary || "The attempt failed without a summary.", evidence: evidence.slice(0, 8) };
}

const short = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v ?? "")).slice(0, 200);

const asLesson = (m: Mistake) =>
  `Attempt ${m.attempt} of this same chore failed: ${m.what}${m.evidence.length ? ` Evidence: ${m.evidence.join(" | ")}.` : ""} Do not repeat it. Choose a different way to reach the same goal.`;

/** A Store that adds this run's mistakes to the lessons the agent starts with. */
function withMistakes(store: Store, mistakes: Mistake[]): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "lessonsFor") return async (userId: string) => [...(await target.lessonsFor(userId)), ...mistakes.map(asLesson)];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export async function runWithImprovement(run: RunChore, req: ChoreRequest, deps: ChoreDeps, opts: ImproveOptions = {}): Promise<ImprovementPlan> {
  const maxAttempts = opts.maxAttempts ?? 2;
  const mistakes: Mistake[] = [];
  const attempts: ImprovementPlan["attempts"] = [];
  let final: Report | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const runId = attempt === 1 ? req.runId : `${req.runId}-retry${attempt - 1}`;
    // Money already moved for this chore: there is nothing left to retry, whatever the last report said.
    if (attempt > 1 && (await deps.store.findReceipt(req.runId))) break;

    final = await run({ ...req, runId }, { ...deps, store: withMistakes(deps.store, mistakes) });
    attempts.push({ runId, status: final.status, summary: final.summary });
    if (!retryable(final) || final.payment) break;

    const mistake = describeMistake(attempt, final, opts.stepsOf ? await opts.stepsOf(runId) : []);
    mistakes.push(mistake);
    await opts.onMistake?.(mistake, req);
  }
  return { attempts, mistakes, final: final! };
}
