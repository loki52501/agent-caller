// One personal-agent-bench task with our doer, graded by the world's own grader. Prints one JSON line.
//   npx tsx --env-file=.env scripts/bench-task.ts --bench-dir <personal-agent-bench checkout> --task <id> [--world <url>]
// The task's world must be running and reachable from the Notte browser at --world (default BAYLINE_BASE_URL):
//   <bench>/.venv/bin/python <traceroot-harbor>/examples/bayline-pay-rent/hosted_world_proxy.py --bench-dir <bench> --task <id> --port 8788
// plus a public tunnel to that port. The proxy serves one task at a time: restart it with the next --task.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MemoryStore } from "../contracts/fakes";
import { runChore } from "../lib/agent/doer/run";
import { ChatConfirmer, parseAskThresholdCents } from "../lib/trust/confirmers/chat";

const { values } = parseArgs({ options: { "bench-dir": { type: "string" }, task: { type: "string" }, world: { type: "string" } } });
const world = (values.world ?? process.env.BAYLINE_BASE_URL ?? "").replace(/\/$/, "");
if (!values["bench-dir"] || !values.task || !world) {
  console.error("usage: scripts/bench-task.ts --bench-dir <dir> --task <id> [--world <url>]  (or set BAYLINE_BASE_URL)");
  process.exit(2);
}
process.env.BAYLINE_BASE_URL = world;

const taskDir = path.join(values["bench-dir"], "tasks", values.task);
const workspaceDir = path.join(taskDir, "environment", "workspace");
const health = (await (await fetch(`${world}/__health`)).json()) as { task?: string };
if (health.task !== values.task) {
  console.error(`the world at ${world} serves task "${health.task}", not "${values.task}". Restart the proxy with --task ${values.task}.`);
  process.exit(2);
}
await fetch(`${world}/__reset`, { method: "POST" });

const started = Date.now();
const store = new MemoryStore();
// The lessons the improvement loop kept, the same file the Codex adapter reads. BENCH_LESSONS=off runs without them.
if (process.env.BENCH_LESSONS !== "off" && existsSync("bench/lessons.md")) {
  store.lessons.set("kai", readFileSync("bench/lessons.md", "utf8").split(/\r?\n/).map((l) => l.replace(/^- /, "").trim()).filter(Boolean));
}
const report = await runChore(
  {
    runId: `bench-${values.task}-${started}`, userId: "kai", mode: "bench", workspaceDir,
    instruction: readFileSync(path.join(taskDir, "instruction.md"), "utf8").trim(),
  },
  { store, confirmer: new ChatConfirmer({ askThresholdCents: parseAskThresholdCents(readFileSync(path.join(workspaceDir, "RULES.md"), "utf8")) }) },
);
const grade = await (await fetch(`${world}/__grade`)).json();
// Full report and every step, for reading why a task failed.
const out = path.join(".runs", `${values.task}-${started}.json`);
mkdirSync(".runs", { recursive: true });
writeFileSync(out, JSON.stringify({ report, steps: store.steps, grade }, null, 2));
console.log(JSON.stringify({ task: values.task, status: report.status, seconds: Math.round((Date.now() - started) / 1000), grade, log: out }));
process.exit(0);
