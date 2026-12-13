// Proves the agent can reach its store from wherever this runs: Postgres on a laptop, HTTPS inside a smol machine.
//   npx tsx --env-file-if-exists=.env scripts/db-ping.ts
import { openStore } from "../store/http";

const { store, memory, via } = await openStore();
console.log(`store over ${via}`);
console.log("spent today by demo, in cents:", await store.spentTodayCents("demo"));
console.log("latest run:", (await store.latestRun("demo")).slice(0, 120));
console.log("remembered items for demo:", (await memory.recall("demo")).length);
await store.close();
await memory.close();
