// Runs against the real database through the tunnel (cd db && npm run tunnel).
// Skipped when the database settings are absent, so it never blocks a laptop without them.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { intentHash } from "../contracts/fakes";
import type { PaymentIntent } from "../contracts/types";
import { PgStore, passcodeHash } from "../store/pg";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env here. The suite below skips itself.
}
const ready = Boolean(process.env.SMOL_DATABASE_URL && process.env.SMOL_DATABASE_URL_AGENT);
// Both laptops run this against one database, so each run gets its own user and runs.
const TAG = Math.random().toString(36).slice(2, 8);
const USER = `t_store_${TAG}`;
const RUN_A = `t_store_${TAG}_run_a`;
const RUN_B = `t_store_${TAG}_run_b`;
process.env.PASSCODE_PEPPER ||= "test-pepper";

const cleanup = `
  delete from payments where user_id = '${USER}';
  delete from approvals where intent_id like '${USER}%';
  delete from payment_intents where user_id = '${USER}';
  delete from suggestions where user_id = '${USER}';
  delete from steps where run_id like '${USER}%';
  delete from runs where user_id = '${USER}';
  delete from auth_tries where user_id = '${USER}';
  delete from users where id = '${USER}';`;

describe.skipIf(!ready)("PgStore on the live database", () => {
  let admin: pg.Client;
  let store: PgStore;
  const intent = (runId: string, amountCents: number): PaymentIntent => ({
    id: `${runId}_intent`,
    runId,
    userId: USER,
    payee: "Bayline Property",
    amountCents,
    currency: "USD",
    pageUrl: "http://bayline.example/pay",
    evidence: "Pay $1,850.00 to Bayline Property",
    instruction: "pay my rent",
    hash: intentHash("Bayline Property", amountCents, "USD", runId),
    createdAt: new Date().toISOString(),
  });

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.SMOL_DATABASE_URL });
    await admin.connect();
    await admin.query(cleanup);
    await admin.query("insert into users (id, name, pin_hash, daily_cap_cents) values ($1, 'Store Test', $2, 250000)", [
      USER,
      passcodeHash(USER, "4821"),
    ]);
    store = new PgStore();
    for (const runId of [RUN_A, RUN_B]) {
      await store.startRun({ runId, userId: USER, instruction: "pay my rent", workspaceDir: "/workspace", mode: "live" });
    }
  }, 30000);

  afterAll(async () => {
    await store?.close();
    await admin?.query(cleanup);
    await admin?.end();
  });

  it("numbers steps in order, even when written at the same time", async () => {
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) => store.recordStep({ runId: RUN_A, kind: "tool_call", persona: "doer", tool: `t${n}`, input: { n } })),
    );
    await store.recordStep({ runId: RUN_A, kind: "verify", persona: "gatekeeper", verified: true, output: { seen: "receipt" } });
    const r = await admin.query("select seq, kind, verified from steps where run_id = $1 order by seq", [RUN_A]);
    expect(r.rows.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.rows[5]).toMatchObject({ kind: "verify", verified: true });
  });

  it("does not throw when a step cannot be recorded", async () => {
    await expect(store.recordStep({ runId: `${USER}_no_such_run`, kind: "reasoning", persona: "doer" })).resolves.toBeUndefined();
  });

  it("spends an approval once, and only for the intent it was issued for", async () => {
    const i = intent(RUN_A, 185000);
    await store.saveIntent(i);
    await store.saveDecision({
      intentId: i.id,
      state: "approved",
      reasons: [],
      approval: {
        id: `${USER}_ap`,
        intentId: i.id,
        intentHash: i.hash,
        method: "fake",
        approvedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    });
    expect(await store.consumeApproval(`${USER}_ap`, intentHash("Bayline Property", 285000, "USD", RUN_A))).toBe(false);
    expect(await store.consumeApproval(`${USER}_ap`, i.hash)).toBe(true);
    expect(await store.consumeApproval(`${USER}_ap`, i.hash)).toBe(false);
  });

  it("records a receipt once and counts it toward today's spend", async () => {
    expect(await store.findReceipt(RUN_A)).toBeNull();
    const receipt = { receiptId: "RCPT-1", payee: "Bayline Property", amountCents: 185000 };
    await store.saveReceipt(RUN_A, receipt);
    await store.saveReceipt(RUN_A, receipt);
    expect(await store.findReceipt(RUN_A)).toEqual(receipt);
    expect(await store.spentTodayCents(USER)).toBe(185000);
  });

  it("refuses a receipt that would pass the daily cap", async () => {
    await expect(store.saveReceipt(RUN_B, { receiptId: "RCPT-2", payee: "Bayline Property", amountCents: 185000 })).rejects.toThrow(/cap/);
    expect(await store.findReceipt(RUN_B)).toBeNull();
  });

  it("accepts the right passcode, then locks after three wrong ones", async () => {
    expect(await store.checkPasscode(USER, "4821")).toBe("ok");
    expect(await store.checkPasscode(USER, "0000")).toBe("wrong");
    expect(await store.checkPasscode(USER, "0000")).toBe("wrong");
    expect(await store.checkPasscode(USER, "0000")).toBe("locked");
    expect(await store.checkPasscode(USER, "4821")).toBe("locked");
  });

  it("loads only lessons that were applied or kept", async () => {
    await admin.query(
      `insert into suggestions (user_id, source, text, status) values
       ($1, 'self', 'check the payee name against RULES.md', 'kept'),
       ($1, 'self', 'a rejected idea', 'dropped'),
       ($1, 'traceroot', 'read the receipt before reporting', 'applied')`,
      [USER],
    );
    expect(await store.lessonsFor(USER)).toEqual(["check the payee name against RULES.md", "read the receipt before reporting"]);
  });
});
