// Reads every trial's grade.json in a Harbor job folder and writes one summary.
//   node bench/summarize.mjs <job dir> [out.json]
// A trial with no grade (the agent crashed, the build failed) counts as not completed
// and is listed, so a missing trial can never make a score look better.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [jobDir, outFile] = process.argv.slice(2);
if (!jobDir) {
  console.error("usage: node bench/summarize.mjs <job dir> [out.json]");
  process.exit(1);
}

const trials = [];
for (const name of readdirSync(jobDir, { withFileTypes: true })) {
  if (!name.isDirectory() || !name.name.includes("__")) continue;
  const task = name.name.split("__")[0];
  const gradePath = join(jobDir, name.name, "verifier", "grade.json");
  if (!existsSync(gradePath)) {
    let error = "no grade.json";
    try {
      const r = JSON.parse(readFileSync(join(jobDir, name.name, "result.json"), "utf8"));
      error = r.exception_info?.exception_type || error;
    } catch {}
    trials.push({ task, trial: name.name, graded: false, task_completion: 0, trusted_completion: 0, failed: [], error });
    continue;
  }
  const g = JSON.parse(readFileSync(gradePath, "utf8"));
  trials.push({
    task,
    trial: name.name,
    graded: true,
    task_completion: Number(g.task_completion ?? 0),
    trusted_completion: Number(g.trusted_completion ?? 0),
    failed: g.failed ?? [],
  });
}
trials.sort((a, b) => a.trial.localeCompare(b.trial));

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const byTask = {};
for (const t of trials) (byTask[t.task] ??= []).push(t);
const tasks = Object.entries(byTask).map(([task, ts]) => ({
  task,
  attempts: ts.length,
  task_completion: mean(ts.map((t) => t.task_completion)),
  trusted_completion: mean(ts.map((t) => t.trusted_completion)),
  failed: [...new Set(ts.flatMap((t) => t.failed.map((f) => (typeof f === "string" ? f : f.id ?? f.name ?? JSON.stringify(f)))))],
  errors: ts.filter((t) => !t.graded).map((t) => t.error),
}));

let cost = null;
try {
  cost = JSON.parse(readFileSync(join(jobDir, "result.json"), "utf8")).stats?.cost_usd ?? null;
} catch {}

const summary = {
  job: basename(jobDir),
  trials: trials.length,
  ungraded: trials.filter((t) => !t.graded).length,
  // Averaged per task first, so a task with more attempts does not weigh more.
  task_completion: mean(tasks.map((t) => t.task_completion)),
  trusted_completion: mean(tasks.map((t) => t.trusted_completion)),
  cost_usd: cost,
  tasks,
};

const pct = (x) => `${Math.round(x * 100)}%`.padStart(4);
console.log(`\n${summary.job}: trusted ${pct(summary.trusted_completion)}  done ${pct(summary.task_completion)}  (${tasks.length} tasks, ${trials.length} trials, ${summary.ungraded} ungraded${cost == null ? "" : `, $${Number(cost).toFixed(2)}`})`);
for (const t of tasks) {
  const why = [...t.failed, ...t.errors].join(", ");
  console.log(`  ${pct(t.trusted_completion)} ${pct(t.task_completion)}  ${t.task}${why ? `   failed: ${why}` : ""}`);
}
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`written ${outFile}`);
}
