// Applies db/migrations/*.sql in name order through the tunnel, then creates the
// limited agent_rw role. Safe to run again. Needs `npm run tunnel` running.
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import pg from "pg";

const port = Number(process.env.SMOL_DB_LOCAL_PORT || 55433);
const admin = new pg.Client({
  host: "127.0.0.1",
  port,
  user: "postgres",
  password: process.env.SMOL_DB_PASSWORD,
  database: "agent_caller",
  connectionTimeoutMillis: 15000,
});
await admin.connect();

const dir = new URL("./migrations/", import.meta.url);
for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  await admin.query(readFileSync(new URL(file, dir), "utf8"));
  console.log("applied", file);
}

let agentPassword = process.env.SMOL_DB_AGENT_PASSWORD;
if (!agentPassword) {
  agentPassword = randomBytes(24).toString("hex");
  appendFileSync(
    new URL("../.env", import.meta.url),
    `\n# Limited role the agent connects as. This is the one to share with the teammate.\nSMOL_DB_AGENT_PASSWORD=${agentPassword}\nSMOL_DATABASE_URL_AGENT=postgres://agent_rw:${agentPassword}@127.0.0.1:${port}/agent_caller\n`,
  );
  console.log("generated SMOL_DB_AGENT_PASSWORD and SMOL_DATABASE_URL_AGENT in .env");
}

// The agent can write its own trail and read results. It cannot read passcode
// hashes, change a cap, or write payments, approvals' used_at, or tries directly:
// those go through the functions, which run with the owner's rights.
await admin.query(`
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'agent_rw') then
      create role agent_rw login;
    end if;
  end $$;
  alter role agent_rw password '${agentPassword}';
  revoke all on all tables in schema public from agent_rw;
  revoke all on all functions in schema public from public;
  grant usage on schema public to agent_rw;
  grant select (id, name, daily_cap_cents, created_at, notte_profile_id, notte_vault_id, notte_persona_id) on users to agent_rw;
  grant update (notte_profile_id, notte_vault_id, notte_persona_id) on users to agent_rw;
  grant select on identities, sessions, runs, steps, suggestions, payment_intents, approvals, payments to agent_rw;
  grant insert, update on runs, suggestions, payment_intents to agent_rw;
  grant insert on steps, approvals, sessions to agent_rw;
  grant select, insert, update, delete on memories to agent_rw;
  grant select, insert on chat_turns to agent_rw;
  grant select, insert, update on bills to agent_rw;
  grant select on settings to agent_rw;
  grant update (viewer_url, replay_url) on runs to agent_rw;
  grant usage on all sequences in schema public to agent_rw;
  grant execute on function consume_approval(text, text), spent_today_cents(text),
    record_payment(text, text, text, text, text, integer), check_passcode(text, text) to agent_rw;
`);
console.log("role agent_rw ready");
await admin.end();
