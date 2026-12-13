// Ask the toolsmith agent for a new tool, composed from the doer's existing ones.
//   npx tsx --env-file=.env scripts/toolsmith.ts "search a site: open its address, type a query in the search box, press search"
// The recipe lands in tools/composed/<name>.json and live chores pick it up on their next run.
import { runToolsmith } from "../agent/toolsmith";

const request = process.argv.slice(2).join(" ").trim();
if (!request) {
  console.error('usage: scripts/toolsmith.ts "<what the new tool should do>"');
  process.exit(2);
}
const r = await runToolsmith(request);
console.log(r.steps.map((s) => `${s.primitive.padEnd(9)} ${s.tool}${s.ok ? "" : "  (sent back)"}`).join("\n"));
console.log(r.written ? `\nWrote ${r.file}\n${JSON.stringify(r.written, null, 2)}` : "\nNo tool was written.");
console.log(`\n${r.summary}${r.traceId ? `\ntraceroot trace: ${r.traceId}` : ""}`);
process.exit(r.written ? 0 : 1);
