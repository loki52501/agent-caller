// Points the agent's phone number at this agent for inbound calls, or puts it back.
//   npx tsx --env-file=.env scripts/vapi-inbound.ts on     # calls to the number reach this agent (needs PUBLIC_BASE_URL)
//   npx tsx --env-file=.env scripts/vapi-inbound.ts off    # restore the assistant that answered before
// "on" saves the previous setting in .data/vapi-previous.json so "off" can restore it exactly.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
};
const SAVED = ".data/vapi-previous.json";
const url = `https://api.vapi.ai/phone-number/${env("VAPI_PHONE_NUMBER_ID")}`;
const headers = { authorization: `Bearer ${env("VAPI_API_KEY")}`, "content-type": "application/json" };
const mode = process.argv[2];

const current = (await (await fetch(url, { headers })).json()) as { assistantId?: string | null; squadId?: string | null; server?: { url?: string } | null };
if (mode === "on") {
  if (!existsSync(SAVED)) {
    mkdirSync(".data", { recursive: true });
    writeFileSync(SAVED, JSON.stringify({ assistantId: current.assistantId ?? null, squadId: current.squadId ?? null, server: current.server ?? null }, null, 2));
  }
  const res = await fetch(url, { method: "PATCH", headers, body: JSON.stringify({ assistantId: null, squadId: null, server: { url: `${env("PUBLIC_BASE_URL").replace(/\/$/, "")}/api/vapi/inbound` } }) });
  console.log(res.ok ? "inbound calls now reach this agent" : `failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
} else if (mode === "off") {
  if (!existsSync(SAVED)) throw new Error(`${SAVED} not found: nothing to restore`);
  const prev = JSON.parse(readFileSync(SAVED, "utf8"));
  const res = await fetch(url, { method: "PATCH", headers, body: JSON.stringify({ assistantId: prev.assistantId, squadId: prev.squadId, server: prev.server }) });
  console.log(res.ok ? "inbound calls restored to the previous assistant" : `failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
} else {
  console.log(`inbound now: assistantId ${current.assistantId ? "set" : "none"}, server ${current.server?.url ? new URL(current.server.url).host : "none"}. Use "on" or "off".`);
}
