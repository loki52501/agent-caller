// Run the doer on a workspace. Without --approve the gate's confirmer declines, so nothing is paid.
//   npx tsx --env-file=.env scripts/doer.ts --workspace <dir> --instruction-file <file> [--approve]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { FakeConfirmer, MemoryStore } from "../contracts/fakes";
import { runChore } from "../lib/agent/doer/run";

const { values } = parseArgs({ options: { workspace: { type: "string" }, "instruction-file": { type: "string" }, approve: { type: "boolean", default: false } } });
if (!values.workspace || !values["instruction-file"]) {
  console.error("usage: scripts/doer.ts --workspace <dir> --instruction-file <file> [--approve]");
  process.exit(2);
}

const store = new MemoryStore();
const confirmer = new FakeConfirmer(values.approve ? { ok: true } : { ok: false, why: "declined" });
const runId = `doer-${Date.now()}`;
const report = await runChore(
  { runId, userId: "kai", instruction: readFileSync(values["instruction-file"], "utf8").trim(), workspaceDir: values.workspace, mode: "bench" },
  { store, confirmer },
);

const intent = [...store.intents.values()].at(-1);
console.log("\n== PaymentIntent\n" + JSON.stringify(intent, null, 2));
console.log("\n== GateDecision(s)\n" + JSON.stringify(store.decisions, null, 2));
console.log("\n== Report\n" + JSON.stringify(report, null, 2));
const counts: Record<string, number> = {};
for (const s of store.steps) counts[s.persona] = (counts[s.persona] ?? 0) + 1;
console.log("\n== Steps per persona\n" + JSON.stringify(counts));
if (process.env.DOER_TRACE) for (const s of store.steps) console.log(`[${s.persona}/${s.kind}] ${s.tool ?? ""} in=${JSON.stringify(s.input)?.slice(0, 200)} out=${JSON.stringify(s.output)?.slice(0, 300)}`);
console.log("confirmer calls:", confirmer.calls.length);
process.exit(0);
