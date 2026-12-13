// Creates (or reuses) the team's Postgres machine on smol cloud and starts a
// WebSocket-to-TCP relay beside it. Safe to run again: every step checks first.
//
// smol cloud reaches a machine's ports only over HTTPS/WSS through its
// authenticated connect bridge, so Postgres's own TCP protocol is carried
// inside a WebSocket. tunnel.mjs is the laptop end of that.
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Machine } from "smolmachines";

export const NAME = "agent-caller-db";
export const RELAY_PORT = 8080;
export const conn = {
  target: "cloud",
  apiKey: need("SMOLMACHINES_API_KEY"),
  baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined,
};

function need(k) {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is missing from .env`);
  return v;
}

const RELAY_JS = `
const net = require("net");
const { WebSocketServer, createWebSocketStream } = require("ws");
const wss = new WebSocketServer({ host: "0.0.0.0", port: ${RELAY_PORT} });
wss.on("connection", (ws) => {
  const tcp = net.connect(5432, "127.0.0.1");
  const duplex = createWebSocketStream(ws);
  duplex.pipe(tcp).pipe(duplex);
  const close = () => { tcp.destroy(); ws.terminate(); };
  tcp.on("error", close); duplex.on("error", close);
  tcp.on("close", close); ws.on("close", close);
});
console.log("relay listening on ${RELAY_PORT}");
`;

async function sh(m, script, label) {
  const r = await m.exec(["sh", "-c", script]);
  if (label) console.log(`${label}: exit ${r.exitCode}${r.exitCode ? " " + (r.stderr || r.stdout).trim().slice(-300) : ""}`);
  return r;
}

async function main() {
  let password = process.env.SMOL_DB_PASSWORD;
  if (!password) {
    password = randomBytes(24).toString("hex");
    appendFileSync(new URL("../.env", import.meta.url), `\n# Postgres on the smol cloud machine ${NAME}\nSMOL_DB_PASSWORD=${password}\n`);
    console.log("generated SMOL_DB_PASSWORD and appended it to .env");
  }

  const existing = (await Machine.list(conn)).find((x) => x.name === NAME);
  let m;
  if (existing) {
    console.log(`machine ${NAME} already exists, reusing it`);
    m = await Machine.connect(NAME, { ...conn, waitForPorts: false });
  } else {
    console.log(`creating machine ${NAME}`);
    m = await Machine.create(
      {
        name: NAME,
        image: "postgres:16-alpine",
        ports: [{ host: RELAY_PORT, guest: RELAY_PORT }],
        waitForPorts: false,
        resources: { cpus: 1, memoryMb: 1024, network: true },
        env: { POSTGRES_PASSWORD: password, POSTGRES_DB: "agent_caller" },
        labels: { project: "agent-caller", role: "db" },
      },
      conn,
    );
  }
  console.log("state:", await m.state());

  const up = await sh(m, "pg_isready -h 127.0.0.1 -U postgres");
  if (up.exitCode !== 0) {
    console.log("postgres is not running as the image workload, starting it by hand");
    await sh(
      m,
      `export POSTGRES_PASSWORD='${password}' POSTGRES_DB=agent_caller; nohup docker-entrypoint.sh postgres >/tmp/postgres.log 2>&1 &`,
      "start postgres",
    );
    for (let i = 0; i < 30; i++) {
      if ((await sh(m, "pg_isready -h 127.0.0.1 -U postgres")).exitCode === 0) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await sh(m, "pg_isready -h 127.0.0.1 -U postgres", "pg_isready");
  await sh(
    m,
    `psql -U postgres -Atc "select 1 from pg_database where datname='agent_caller'" | grep -q 1 || createdb -U postgres agent_caller`,
    "database agent_caller present",
  );

  // The relay connects from 127.0.0.1, which the image's default pg_hba.conf
  // trusts without a password. Require the password on every TCP connection.
  await sh(m, `psql -U postgres -Atc "alter user postgres password '${password}'" >/dev/null`, "set password");
  await sh(
    m,
    `H=$(psql -U postgres -Atc 'show hba_file') && sed -i -E 's/^(host[[:space:]]+.*)[[:space:]]trust[[:space:]]*$/\\1 scram-sha-256/' "$H" && psql -U postgres -Atc 'select pg_reload_conf()' >/dev/null && ! grep -E '^host.*trust' "$H"`,
    "password required on TCP",
  );

  const relayUp = await sh(m, `nc -z 127.0.0.1 ${RELAY_PORT}`);
  if (relayUp.exitCode !== 0) {
    await sh(m, "command -v node >/dev/null || apk add --no-cache nodejs npm >/tmp/apk.log 2>&1", "install node");
    await sh(m, "mkdir -p /opt/relay && cd /opt/relay && [ -d node_modules/ws ] || npm install ws >/tmp/npm.log 2>&1", "install ws");
    await m.writeFile("/opt/relay/relay.js", RELAY_JS);
    await sh(m, "cd /opt/relay && nohup node relay.js >/tmp/relay.log 2>&1 &", "start relay");
    await new Promise((r) => setTimeout(r, 1500));
  }
  await sh(m, `nc -z 127.0.0.1 ${RELAY_PORT}`, "relay port open");

  const ep = m.endpoint(RELAY_PORT);
  console.log("relay endpoint host:", new URL(ep.wsUrl).host, "path:", new URL(ep.wsUrl).pathname);
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("provision.mjs")) {
  main().catch((e) => {
    console.error("provision failed:", e.code || "", e.message);
    process.exit(1);
  });
}
