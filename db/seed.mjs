// Creates or updates one user. Safe to run again.
//   npm run seed -- <userId> "<name>" <dailyCapUsd> [phone]
// The passcode comes from SEED_PASSCODE, or a random six digits written to .env as
// DEMO_PASSCODE. It is hashed exactly as store/pg.ts hashes it, and never printed.
import { randomInt, scryptSync } from "node:crypto";
import { appendFileSync } from "node:fs";
import pg from "pg";

const [userId, name, capUsd, phone] = process.argv.slice(2);
if (!userId || !name || !capUsd) {
  console.error('usage: npm run seed -- <userId> "<name>" <dailyCapUsd> [phone]');
  process.exit(1);
}
const pepper = process.env.PASSCODE_PEPPER;
if (!pepper) throw new Error("PASSCODE_PEPPER is not set");

let passcode = process.env.SEED_PASSCODE || process.env.DEMO_PASSCODE;
if (!passcode) {
  passcode = String(randomInt(0, 1_000_000)).padStart(6, "0");
  appendFileSync(new URL("../.env", import.meta.url), `\n# Passcode of the seeded demo user\nDEMO_PASSCODE=${passcode}\n`);
  console.log("generated DEMO_PASSCODE in .env");
}
const hash = scryptSync(passcode, `${pepper}:${userId}`, 32).toString("hex");

const db = new pg.Client({ connectionString: process.env.SMOL_DATABASE_URL });
await db.connect();
await db.query(
  `insert into users (id, name, pin_hash, daily_cap_cents) values ($1, $2, $3, $4)
   on conflict (id) do update set name = excluded.name, pin_hash = excluded.pin_hash, daily_cap_cents = excluded.daily_cap_cents`,
  [userId, name, hash, Math.round(Number(capUsd) * 100)],
);
if (phone) {
  await db.query(
    `insert into identities (user_id, channel, address, verified_at) values ($1, 'voice', $2, now()), ($1, 'sms', $2, now())
     on conflict (channel, address) do update set user_id = excluded.user_id`,
    [userId, phone],
  );
}
const r = await db.query("select id, name, daily_cap_cents from users where id = $1", [userId]);
console.log("user ready:", JSON.stringify(r.rows[0]), phone ? "with phone identity" : "without a phone identity");
await db.end();
