// Runs a command from this repo inside a fresh smol cloud microVM.
//   node --env-file=.env smol/cloud-run.mjs -- npx tsx scripts/doctor.ts
//   node --env-file=.env smol/cloud-run.mjs --keep -- npx tsx scripts/chore.ts pay-electric-bill
//
// Containment, the same as smol/run.sh does locally:
// - API keys never enter the VM. Each is a smol credential: the guest holds a
//   placeholder and smol swaps in the real value only on requests to that key's host.
// - Outbound network is limited to an allow list of hosts.
// - The VM gets the committed code only (git archive of HEAD): no .env, no node_modules.
// - The VM is deleted when the command ends, unless --keep is given.
import { execFileSync } from "node:child_process";
import { Machine } from "smolmachines";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const flags = split === -1 ? argv : argv.slice(0, split);
const command = split === -1 ? [] : argv.slice(split + 1);
if (command.length === 0) {
  console.error("usage: node --env-file=.env smol/cloud-run.mjs [--keep] [--allow-host <host>]... -- <command...>");
  process.exit(1);
}
const keep = flags.includes("--keep");
// --with-db: start the database tunnel inside the VM, so the agent writes to the team's Postgres.
const withDb = flags.includes("--with-db");
const extraHosts = flags.flatMap((f, i) => (f === "--allow-host" ? [flags[i + 1]] : []));

const conn = { target: "cloud", apiKey: need("SMOLMACHINES_API_KEY"), baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined };
function need(k) {
  if (!process.env[k]) throw new Error(`${k} is missing from .env`);
  return process.env[k];
}
const hostOf = (url) => new URL(url).host;

// key -> the one host it may be sent to
const secrets = [
  ["notte", "NOTTE_API_KEY", "api.notte.cc"],
  ["openai", "OPENAI_API_KEY", "api.openai.com"],
  ["anthropic", "ANTHROPIC_API_KEY", "api.anthropic.com"],
  ["traceroot", "TRACEROOT_API_KEY", hostOf(process.env.TRACEROOT_HOST_URL || "https://app.traceroot.ai")],
  ...(withDb ? [["smol", "SMOLMACHINES_API_KEY", hostOf(process.env.SMOLMACHINES_BASE_URL || "https://api.smolmachines.com")]] : []),
].filter(([, envVar]) => process.env[envVar]);

const credentials = secrets.map(([name, envVar, host]) => ({ name: `agent-caller-${name}`, envVar, hosts: [host], value: process.env[envVar] }));
const allowHosts = [...new Set(["registry.npmjs.org", ...secrets.map(([, , host]) => host), ...extraHosts])];

const plain = {};
for (const k of ["LLM_PROVIDER", "LLM_MODEL", "MAX_PER_PAYMENT_USD", "MAX_DAILY_USD", "ALLOWED_PAYEES", "APPROVAL_TIMEOUT_SEC", "TRACEROOT_HOST_URL"]) {
  if (process.env[k]) plain[k] = process.env[k];
}
plain.NOTTE_SDK_DISABLE_VERSION_CHECK = "1";
if (withDb) {
  // The limited agent_rw login. It is not an HTTP key, so it cannot be a placeholder; it can only do what that role may do.
  for (const k of ["SMOLMACHINES_BASE_URL", "SMOL_DATABASE_URL_AGENT", "PASSCODE_PEPPER"]) plain[k] = need(k);
}

const name = `agent-caller-run-${Date.now().toString(36)}`;
console.log(`[smol] creating ${name}`);
console.log(`[smol] allowed hosts: ${allowHosts.join(", ")}`);
console.log(`[smol] keys held as placeholders: ${secrets.map(([, envVar]) => envVar).join(", ")}`);

const t0 = Date.now();
const m = await Machine.create(
  {
    name,
    image: "node:24-alpine",
    resources: { cpus: 2, memoryMb: 2048, network: true, allowHosts },
    credentials,
    env: plain,
    labels: { project: "agent-caller", role: "agent" },
    ttlSeconds: 3600,
  },
  conn,
);
console.log(`[smol] machine ready in ${Date.now() - t0} ms`);

let exitCode = 1;
try {
  const kernel = await m.exec(["sh", "-c", "uname -sr; echo NOTTE_API_KEY inside the VM starts with: $(echo $NOTTE_API_KEY | cut -c1-16)"]);
  console.log(`[smol] ${kernel.stdout.trim().replace(/\n/g, "\n[smol] ")}`);

  const tar = execFileSync("git", ["archive", "--format=tar.gz", "HEAD"], { maxBuffer: 256 * 1024 * 1024 });
  await m.writeFile("/tmp/src.tgz", tar);
  const unpack = await m.exec(["sh", "-c", "mkdir -p /app && tar -xzf /tmp/src.tgz -C /app && rm /tmp/src.tgz && ls /app | wc -l"]);
  console.log(`[smol] code copied in (${(tar.length / 1024).toFixed(0)} kB, ${unpack.stdout.trim()} entries)`);

  const install = await m.exec(["sh", "-c", "cd /app && npm ci --no-audit --no-fund --loglevel=error 2>&1 | tail -5"], { timeout: 600 });
  console.log(`[smol] npm ci exit ${install.exitCode} ${install.stdout.trim().slice(-300)}`);
  if (install.exitCode !== 0) throw new Error("npm ci failed inside the machine");

  if (withDb) {
    const dbInstall = await m.exec(["sh", "-c", "cd /app/db && npm ci --omit=optional --no-audit --no-fund --loglevel=error 2>&1 | tail -3"], { timeout: 300 });
    if (dbInstall.exitCode !== 0) throw new Error(`db tools install failed: ${dbInstall.stdout.slice(-200)}`);
    await m.exec(["sh", "-c", "cd /app/db && nohup node tunnel.mjs >/tmp/tunnel.log 2>&1 &"]);
    const up = await m.exec(["sh", "-c", "for i in $(seq 1 20); do nc -z 127.0.0.1 55433 && exit 0; sleep 1; done; cat /tmp/tunnel.log; exit 1"]);
    console.log(up.exitCode === 0 ? "[smol] database tunnel is up inside the VM" : `[smol] database tunnel failed: ${up.stdout.slice(-300)}`);
    if (up.exitCode !== 0) throw new Error("database tunnel did not start inside the machine");
  }
  console.log(`[smol] running: ${command.join(" ")}`);
  const run = await m.exec(["sh", "-c", `cd /app && ${command.map((c) => `'${c.replace(/'/g, "'\\''")}'`).join(" ")} 2>&1`], { timeout: 1500 });
  process.stdout.write(run.stdout);
  exitCode = run.exitCode;
  console.log(`[smol] command exit ${exitCode}`);
} finally {
  if (keep) console.log(`[smol] kept machine ${name}`);
  else {
    await m.delete().catch((e) => console.error(`[smol] delete failed: ${e.message}`));
    console.log(`[smol] machine ${name} deleted`);
  }
}
process.exit(exitCode);
