// Runs against the real database through the tunnel. Skipped without the database settings.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { PgMemory, looksSecret } from "../store/memory";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env here. The live suite skips itself.
}
const ready = Boolean(process.env.SMOL_DATABASE_URL && process.env.SMOL_DATABASE_URL_AGENT);
// Both laptops run this against one database, so each run gets its own user.
const USER = `t_memory_${Math.random().toString(36).slice(2, 8)}`;
const cleanup = `delete from memories where user_id = '${USER}'; delete from chat_turns where user_id = '${USER}'; delete from users where id = '${USER}';`;

describe("looksSecret", () => {
  it("flags passcodes, passwords and card numbers, and lets ordinary preferences through", () => {
    expect(looksSecret("bank password", "hunter2")).toBe(true);
    expect(looksSecret("note", "my pin is 4821")).toBe(true);
    expect(looksSecret("card", "4111 1111 1111 1111")).toBe(true);
    expect(looksSecret("seat", "aisle, near the front")).toBe(false);
    expect(looksSecret("rent due day", "the 1st of each month")).toBe(false);
  });
});

describe.skipIf(!ready)("PgMemory on the live database", () => {
  let admin: pg.Client;
  let memory: PgMemory;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.SMOL_DATABASE_URL });
    await admin.connect();
    await admin.query(cleanup);
    await admin.query("insert into users (id, name, pin_hash, daily_cap_cents) values ($1, 'Memory Test', 'x', 0)", [USER]);
    memory = new PgMemory();
  }, 30000);

  afterAll(async () => {
    await memory?.close();
    await admin?.query(cleanup);
    await admin?.end();
  });

  it("remembers across a new connection, and a second save replaces the first", async () => {
    await memory.remember(USER, { kind: "preference", key: "seat", value: "window" });
    await memory.remember(USER, { kind: "preference", key: "seat", value: "aisle" });
    await memory.remember(USER, { kind: "task", key: "current", value: "paying December rent" });
    const again = new PgMemory();
    const items = await again.recall(USER);
    await again.close();
    expect(items.map((i) => [i.kind, i.key, i.value])).toEqual([
      ["preference", "seat", "aisle"],
      ["task", "current", "paying December rent"],
    ]);
  });

  it("forgets one item and leaves the rest", async () => {
    await memory.forget(USER, "task", "current");
    expect((await memory.recall(USER)).map((i) => i.key)).toEqual(["seat"]);
  });

  it("refuses to remember a secret", async () => {
    await expect(memory.remember(USER, { kind: "fact", key: "bank password", value: "hunter2" })).rejects.toThrow(/secret/);
    expect((await memory.recall(USER)).map((i) => i.key)).toEqual(["seat"]);
  });

  it("keeps the conversation in order and strips a login reply before storing it", async () => {
    const at = (s: number) => new Date(1797000000000 + s * 1000).toISOString();
    await memory.appendTurn(USER, { role: "user", channel: "telegram", text: "pay my rent", at: at(1) });
    await memory.appendTurn(USER, { role: "agent", channel: "telegram", text: "On it.", at: at(2) });
    await memory.appendTurn(USER, { role: "user", channel: "telegram", text: "LOGIN K7Q2\nuser: kai\npass: hunter2", at: at(3) });
    const turns = await memory.history(USER, 2);
    expect(turns.map((t) => t.text)).toEqual(["On it.", "[removed: this message held a secret]"]);
    const raw = await admin.query("select count(*)::int as n from chat_turns where user_id = $1 and text like '%hunter2%'", [USER]);
    expect(raw.rows[0].n).toBe(0);
  });
});
