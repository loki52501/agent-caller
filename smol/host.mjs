// Hosts the always-on agent (scripts/agent.ts) on one smol cloud machine, Telegram only.
//   node --env-file=.env smol/host.mjs          create or reuse the machine, copy the committed code in, start the agent
//   node --env-file=.env smol/host.mjs logs     last lines of the agent's log
//   node --env-file=.env smol/host.mjs stop     delete the machine
//
// What works there: Telegram in and out, chores in a Notte browser, web search, the Store and Memory over HTTPS.
// What does not: phone calls and texts. smol reaches a machine's ports only through its authenticated bridge, so
// Vapi and Twilio webhooks cannot get in. Payments are approved by passcode in the chat instead of on a call.
// API keys stay outside the machine as smol credentials, as in cloud-run.mjs; the Telegram token and the search
// key ride in a URL or a body, so they go in as plain values.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { Machine } from "smolmachines";

const NAME = "agent-caller-agent";
const need = (k) => {
  if (!process.env[k]) throw new Error(`${k} is missing from .env`);
  return process.env[k];
};
const conn = { target: "cloud", apiKey: need("SMOLMACHINES_API_KEY"), baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined };
const hostOf = (url) => new URL(url).host;
const mode = process.argv[2] ?? "start";

const existing = (await Machine.list(conn)).find((x) => x.name === NAME);
if (mode === "logs" || mode === "stop") {
  if (!existing) {
    console.log(`no machine named ${NAME}`);
    process.exit(0);
  }
  const m = await Machine.connect(NAME, { ...conn, waitForPorts: false });
  if (mode === "stop") {
    await m.delete();
    console.log(`deleted ${NAME}`);
  } else {
    const r = await m.exec(["sh", "-c", "pgrep -f '[s]cripts/agent.ts' >/dev/null && echo RUNNING || echo NOT RUNNING; tail -n 40 /tmp/agent.log"]);
    console.log(r.stdout);
  }
  process.exit(0);
}

const secrets = [
  ["notte", "NOTTE_API_KEY", "api.notte.cc"],
  ["openai", "OPENAI_API_KEY", "api.openai.com"],
  ["anthropic", "ANTHROPIC_API_KEY", "api.anthropic.com"],
  ["traceroot", "TRACEROOT_API_KEY", hostOf(process.env.TRACEROOT_HOST_URL || "https://app.traceroot.ai")],
  ["smol", "SMOLMACHINES_API_KEY", hostOf(process.env.SMOLMACHINES_BASE_URL || "https://api.smolmachines.com")],
].filter(([, envVar]) => process.env[envVar]);
const credentials = secrets.map(([name, envVar, host]) => ({ name: `agent-caller-${name}`, envVar, hosts: [host], value: process.env[envVar] }));

const db = await Machine.connect("agent-caller-db", conn);
const storeUrl = db.endpoint(8080, "rpc").httpUrl;
const allowHosts = [...new Set(["registry.npmjs.org", "api.telegram.org", "api.parallel.ai", hostOf(storeUrl), ...secrets.map(([, , host]) => host)])];

const plain = { STORE_RPC_URL: storeUrl, NOTTE_SDK_DISABLE_VERSION_CHECK: "1", KEEP_BROWSER_SECONDS: "240" };
for (const k of ["LLM_PROVIDER", "LLM_MODEL", "MAX_PER_PAYMENT_USD", "MAX_DAILY_USD", "ALLOWED_PAYEES", "APPROVAL_TIMEOUT_SEC", "TRACEROOT_HOST_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_BOT_USERNAME", "AGENT_USER", "DEMO_WORKSPACE", "WEB_WORKSPACE", "PARALLEL_API_KEY"])
  if (process.env[k]) plain[k] = process.env[k].trim();

let m;
if (existing) {
  console.log(`[host] machine ${NAME} exists, reusing it`);
  m = await Machine.connect(NAME, { ...conn, waitForPorts: false });
} else {
  console.log(`[host] creating ${NAME}; allowed hosts: ${allowHosts.join(", ")}`);
  m = await Machine.create(
    { name: NAME, image: "node:24-alpine", resources: { cpus: 2, memoryMb: 2048, network: true, allowHosts }, credentials, env: plain, labels: { project: "agent-caller", role: "agent-host" }, ttlSeconds: Number(process.env.HOST_TTL_SECONDS || 21600) },
    conn,
  );
}
console.log(`[host] keys held as placeholders: ${secrets.map(([, envVar]) => envVar).join(", ")}`);

const sh = async (script, timeout = 120) => m.exec(["sh", "-c", script], { timeout });
await sh("pkill -f '[s]cripts/agent.ts' || true; rm -rf /app && mkdir -p /app");
const tar = execFileSync("git", ["archive", "--format=tar.gz", "HEAD"], { maxBuffer: 256 * 1024 * 1024 });
await m.writeFile("/tmp/src.tgz", tar);
await sh("tar -xzf /tmp/src.tgz -C /app && rm /tmp/src.tgz");
console.log(`[host] code copied in (${(tar.length / 1024).toFixed(0)} kB, commit ${execFileSync("git", ["rev-parse", "--short", "HEAD"]).toString().trim()})`);
for (const dir of ["demo/web", "demo/parabank"]) {
  if (existsSync(`${dir}/vault.json`)) await m.writeFile(`/app/${dir}/vault.json`, readFileSync(`${dir}/vault.json`));
}
const install = await sh("cd /app && npm ci --no-audit --no-fund --loglevel=error 2>&1 | tail -5", 600);
console.log(`[host] npm ci exit ${install.exitCode} ${install.stdout.trim().slice(-300)}`);
if (install.exitCode !== 0) process.exit(1);

await sh("cd /app && (nohup npx tsx scripts/agent.ts > /tmp/agent.log 2>&1 &) ; sleep 1");
const check = await sh("sleep 25; pgrep -f '[s]cripts/agent.ts' >/dev/null && echo RUNNING || echo NOT RUNNING; tail -n 25 /tmp/agent.log", 90);
console.log(check.stdout);
process.exit(check.stdout.startsWith("RUNNING") ? 0 : 1);
