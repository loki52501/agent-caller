// The improvement loop. Problems come in from two places, become suggestions,
// get applied as lessons, and stay only if a rerun of the same cases scores higher.
//
//   node --env-file=.env evals/reinforce.mjs pull                      traceroot signals  -> suggestions (proposed)
//   node --env-file=.env evals/reinforce.mjs bench <summary.json>      failed bench checks -> suggestions (proposed)
//   node --env-file=.env evals/reinforce.mjs list
//   node --env-file=.env evals/reinforce.mjs lesson <id> "<lesson>"    turn a problem into one instruction and apply it
//   node --env-file=.env evals/reinforce.mjs judge <before.json> <after.json>   keep or drop what was applied
//
// Applied and kept lessons are written to bench/lessons.md (the benchmark agent reads it)
// and are what Store.lessonsFor() returns to the live agent's pre-flight.
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";

const USER = process.env.LESSONS_USER || "demo";
const LESSONS_FILE = new URL("../bench/lessons.md", import.meta.url);
const [cmd, ...args] = process.argv.slice(2);
const db = new pg.Client({ connectionString: process.env.SMOL_DATABASE_URL });
await db.connect();

async function propose(source, externalId, text, runId = null) {
  const r = await db.query(
    `insert into suggestions (user_id, run_id, source, external_id, text) values ($1, $2, $3, $4, $5)
     on conflict (source, external_id) do nothing returning id`,
    [USER, runId, source, externalId, text],
  );
  return r.rowCount === 1;
}

async function traceroot(path) {
  const host = process.env.TRACEROOT_HOST_URL ?? "https://app.traceroot.ai";
  const res = await fetch(`${host}/api/v1/public/${path}`, { headers: { Authorization: `Bearer ${process.env.TRACEROOT_API_KEY}` } });
  if (!res.ok) throw new Error(`traceroot ${path}: HTTP ${res.status}`);
  return res.json();
}

async function writeLessons() {
  const r = await db.query("select text from suggestions where user_id = $1 and status in ('applied', 'kept') order by created_at", [USER]);
  writeFileSync(LESSONS_FILE, r.rows.map((x) => `- ${x.text}`).join("\n") + (r.rowCount ? "\n" : ""));
  console.log(`bench/lessons.md now holds ${r.rowCount} lesson(s)`);
}

if (cmd === "pull") {
  let added = 0;
  const { data: signals } = await traceroot("signals?status=open");
  for (const s of signals) {
    const detail = (await traceroot(`signals/${s.id ?? s.signal_id}`)).data ?? s;
    const title = detail.title ?? detail.name ?? "Untitled signal";
    const rca = detail.root_cause_analysis ?? detail.rca ?? detail.analysis;
    const fix = typeof rca === "string" ? rca : (rca?.recommendation ?? rca?.summary ?? "");
    const text = `[traceroot signal] ${title}: ${detail.summary ?? ""}${fix ? ` Suggested fix: ${fix}` : ""}`.trim();
    if (await propose("traceroot", String(s.id ?? s.signal_id), text)) added += 1;
  }
  console.log(`traceroot: ${signals.length} open signal(s), ${added} new suggestion(s)`);
} else if (cmd === "bench") {
  const summary = JSON.parse(readFileSync(args[0], "utf8"));
  const tasksByCheck = {};
  for (const t of summary.tasks) for (const check of [...t.failed, ...t.errors]) (tasksByCheck[check] ??= []).push(t.task);
  let added = 0;
  for (const [check, tasks] of Object.entries(tasksByCheck)) {
    // A check that fails again in a later round is a new problem to solve, so the round is part of its id.
    if (await propose("self", `bench:${args[1] ? `${args[1]}:` : ""}${check}`, `[benchmark check failed] ${check} (in ${summary.job}: ${tasks.join(", ")})`)) added += 1;
  }
  console.log(`${summary.job}: ${Object.keys(tasksByCheck).length} distinct failed check(s), ${added} new suggestion(s)`);
} else if (cmd === "list") {
  const r = await db.query("select id, source, status, score_before, score_after, text from suggestions where user_id = $1 order by id", [USER]);
  for (const x of r.rows) {
    const scores = x.score_before == null ? "" : ` ${Math.round(x.score_before * 100)}% -> ${Math.round(x.score_after * 100)}%`;
    console.log(`#${x.id} ${x.source.padEnd(9)} ${x.status.padEnd(8)}${scores}  ${x.text.slice(0, 220)}`);
  }
  if (r.rowCount === 0) console.log("no suggestions yet");
} else if (cmd === "lesson") {
  const [id, lesson] = args;
  const r = await db.query("update suggestions set text = $2, status = 'applied' where id = $1 and user_id = $3 returning id", [id, lesson, USER]);
  if (r.rowCount === 0) throw new Error(`no suggestion #${id}`);
  await writeLessons();
} else if (cmd === "judge") {
  const before = JSON.parse(readFileSync(args[0], "utf8")).trusted_completion;
  const after = JSON.parse(readFileSync(args[1], "utf8")).trusted_completion;
  const status = after > before ? "kept" : "dropped";
  const r = await db.query(
    "update suggestions set score_before = $1, score_after = $2, status = $3 where user_id = $4 and status = 'applied' returning id",
    [before, after, status, USER],
  );
  console.log(`trusted completion ${Math.round(before * 100)}% -> ${Math.round(after * 100)}%: ${r.rowCount} applied lesson(s) ${status}`);
  await writeLessons();
} else {
  console.error("commands: pull | bench <summary.json> | list | lesson <id> \"<text>\" | judge <before.json> <after.json>");
  process.exitCode = 1;
}
await db.end();
