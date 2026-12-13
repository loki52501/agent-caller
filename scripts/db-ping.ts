// Proves the agent's database login works from wherever this runs.
//   npx tsx --env-file-if-exists=.env scripts/db-ping.ts
import { PgStore } from "../store/pg";

const store = new PgStore();
console.log("spent today by demo, in cents:", await store.spentTodayCents("demo"));
console.log("lessons for demo:", (await store.lessonsFor("demo")).length);
await store.close();
