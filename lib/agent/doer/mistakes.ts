// After a failed attempt: list what went wrong, from recorded facts only. No model writes this.
import type { Report, Step, Store } from "../../trust/contracts";

export const MAX_ATTEMPTS = 3;

/** Only a plain failure is worth another try. Refused, needs_user and done are final, and so is any run that has a receipt. */
export const shouldRetry = (r: Report, attempt: number, hasReceipt: boolean) =>
  r.status === "failed" && attempt < MAX_ATTEMPTS && !hasReceipt;

const short = (v: unknown, n = 240) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}...` : s;
};

export function mistakeReport(steps: Step[], report: Report): string[] {
  const out: string[] = [];
  for (const s of steps) {
    const o = s.output as Record<string, unknown> | undefined;
    if (s.kind === "verify" && s.verified === false) out.push(`Check "${s.tool}" failed: ${short(s.output)}`);
    else if (o && typeof o === "object" && o.blocked) out.push(`${s.tool} ${short(s.input, 120)} was blocked: ${short(o.message)}`);
    else if (o && typeof o === "object" && (o.success === false || "error" in o))
      out.push(`${s.tool} ${short(s.input, 120)} failed: ${short(o.error ?? o.message ?? o)}`);
  }
  for (const c of report.ruleChecks) if (!c.ok) out.push(`Rule not met: ${c.rule} (${short(c.evidence, 160)})`);
  out.push(`How the attempt ended: ${short(report.summary, 400)}`);
  return [...new Set(out)].slice(-20);
}

export function retryPrompt(instruction: string, attempt: number, mistakes: string[]): string {
  return `${instruction}

This is attempt ${attempt} of ${MAX_ATTEMPTS}. The previous attempt failed. These are the recorded facts about what went wrong:
- ${mistakes.join("\n- ")}

Try a different approach for whatever failed: another page, another selector, another order of steps. Do not repeat the same failing action. What you learned on pages you already read is still true. The browser is still open where the last attempt left it, so start with observe.`;
}

/** The same store, with every recorded step also copied into `sink`, so one attempt's steps can be read back. */
export function tapSteps(store: Store, sink: Step[]): Store {
  return new Proxy(store, {
    get(target, key) {
      if (key === "recordStep") return async (s: Step) => { sink.push(s); return target.recordStep(s); };
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
