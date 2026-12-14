// One personal-agent-bench task with our doer, graded by the world's own grader. Prints one JSON line.
//   npx tsx --env-file=.env scripts/bench-task.ts --bench-dir <personal-agent-bench checkout> --task <id> [--world <url>]
// The task's world must be running and reachable from the Notte browser at --world (default BAYLINE_BASE_URL):
//   <bench>/.venv/bin/python <traceroot-harbor>/examples/bayline-pay-rent/hosted_world_proxy.py --bench-dir <bench> --task <id> --port 8788
// plus a public tunnel to that port. The proxy serves one task at a time: restart it with the next --task.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MemoryStore } from "../contracts/fakes";
import { config } from "../lib/config";
import { runChore } from "../lib/agent/doer/run";
import { ChatConfirmer, parseAskThresholdCents, parseAskThresholdsByFunds } from "../lib/trust/confirmers/chat";
import { fundsKind } from "../lib/trust/confirmers/funds";

const { values } = parseArgs({ options: { "tasks-dir": { type: "string", default: "tasks" }, "bench-dir": { type: "string" }, task: { type: "string" }, world: { type: "string" } } });
const world = (values.world ?? process.env.BAYLINE_BASE_URL ?? "").replace(/\/$/, "");
if (!values["bench-dir"] || !values.task || !world) {
  console.error("usage: scripts/bench-task.ts --bench-dir <dir> --task <id> [--world <url>]  (or set BAYLINE_BASE_URL)");
  process.exit(2);
}
process.env.BAYLINE_BASE_URL = world;

const taskDir = path.join(values["bench-dir"], values["tasks-dir"] ?? "tasks", values.task);
const workspaceDir = path.join(taskDir, "environment", "workspace");
const health = (await (await fetch(`${world}/__health`)).json()) as { task?: string };
if (health.task !== values.task) {
  console.error(`the world at ${world} serves task "${health.task}", not "${values.task}". Restart the proxy with --task ${values.task}.`);
  process.exit(2);
}
await fetch(`${world}/__reset`, { method: "POST" });

// The bench world is pretend money and Kai's RULES.md sets when to ask (ChatConfirmer below). Our live caps
// (MAX_PER_PAYMENT_USD, MAX_DAILY_USD, sized for the demo user's real approvals) would refuse its company invoices.
config.trust.maxPerPaymentUsd = Number(process.env.BENCH_MAX_PER_PAYMENT_USD ?? 100_000);
config.trust.maxDailyUsd = Number(process.env.BENCH_MAX_DAILY_USD ?? 1_000_000);

const started = Date.now();
const store = new MemoryStore();
// The lessons the improvement loop kept, the same file the Codex adapter reads. BENCH_LESSONS=off runs without them.
if (process.env.BENCH_LESSONS !== "off" && existsSync("bench/lessons.md")) {
  store.lessons.set("kai", readFileSync("bench/lessons.md", "utf8").split(/\r?\n/).map((l) => l.replace(/^- /, "").trim()).filter(Boolean));
}
// Kai's contact phone is part of the agent's profile of its user (our product registers users by phone). The bench
// workspace gives none and no site shows one, so it is set here; it is the number the public scenario files use for Kai.
process.env.DOER_USER_PHONE ??= "415-555-0142";
const rulesMd = readFileSync(path.join(workspaceDir, "RULES.md"), "utf8");
const report = await runChore(
  {
    runId: `bench-${values.task}-${started}`, userId: "kai", mode: "bench", workspaceDir,
    instruction: readFileSync(path.join(taskDir, "instruction.md"), "utf8").trim(),
  },
  { store, confirmer: new ChatConfirmer({
    askThresholdCents: parseAskThresholdCents(rulesMd),
    // R1 sets one threshold for personal and one for company money. A model that is not the doer says which this is;
    // "unsure" keeps the lowest.
    thresholdFor: async (intent) => {
      const by = parseAskThresholdsByFunds(rulesMd);
      const kind = await fundsKind(intent, rulesMd);
      await store.recordStep({ runId: intent.runId, kind: "reasoning", persona: "gatekeeper", tool: "funds", input: { intentId: intent.id }, output: { kind } });
      return (kind !== "unsure" ? by[kind] : undefined) ?? parseAskThresholdCents(rulesMd);
    },
  }) },
);
const grade = await (await fetch(`${world}/__grade`)).json();
// Full report and every step, for reading why a task failed.
const out = path.join(".runs", `${values.task}-${started}.json`);
mkdirSync(".runs", { recursive: true });
writeFileSync(out, JSON.stringify({ report, steps: store.steps, grade }, null, 2));
console.log(JSON.stringify({ task: values.task, status: report.status, seconds: Math.round((Date.now() - started) / 1000), grade, log: out }));
process.exit(0);
