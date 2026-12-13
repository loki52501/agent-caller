// One chore, start to finish, with the store this environment offers.
//   npx tsx --env-file-if-exists=.env scripts/chore-once.ts --workspace demo/parabank [--confirmer approve|decline] [--user demo]
// Used to run the agent inside a smol machine: smol/cloud-run.mjs --with-db --vault demo/parabank -- npx tsx scripts/chore-once.ts ...
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FakeConfirmer } from "../contracts/fakes";
import { runChore } from "../lib/agent/doer/run";
import { openStore } from "../store/http";

const { values } = parseArgs({ options: { workspace: { type: "string" }, user: { type: "string", default: "demo" }, confirmer: { type: "string", default: "decline" }, instruction: { type: "string" } } });
if (!values.workspace) {
  console.error("usage: scripts/chore-once.ts --workspace <dir> [--confirmer approve|decline] [--user demo]");
  process.exit(2);
}
const { store, via } = await openStore();
const req = {
  runId: `vm-${Date.now()}`,
  userId: values.user!,
  mode: "live" as const,
  workspaceDir: values.workspace,
  // --instruction overrides the workspace's own instruction.md.
  instruction: values.instruction ?? readFileSync(join(values.workspace, "instruction.md"), "utf8").trim(),
};
console.log(`run ${req.runId}, store over ${via}, confirmer ${values.confirmer}`);
await store.startRun(req, { channel: "cli" });
const report = await runChore(req, { store, confirmer: new FakeConfirmer(values.confirmer === "approve" ? { ok: true } : { ok: false, why: "declined" }) });
await store.finishRun(report);
console.log(JSON.stringify({ status: report.status, gate: report.gate?.state, capDecision: report.capDecision, payment: report.payment ?? null, summary: report.summary.slice(0, 400) }, null, 2));
console.log("status line:", await store.latestRun(req.userId));
process.exit(0);
