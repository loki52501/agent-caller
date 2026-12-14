// The Postgres Store. It connects as the limited agent_rw role, so the money
// rules are held by database functions, not by this code: an approval is spent
// once, a payment is refused over the cap, three wrong passcodes lock the user.
import { scryptSync } from "node:crypto";
import pg from "pg";
import { primitiveOf } from "../agent/primitives";
import type { ChoreRequest, GateDecision, PaymentIntent, Receipt, Report, Step, Store } from "../contracts/types";

export type Bill = { id: number; userId: string; payee: string; amountCents: number; dueDate: string; status: string; notified: boolean };

/** The passcode is hashed with a pepper that is never stored in the database. */
export function passcodeHash(userId: string, digits: string, pepper = process.env.PASSCODE_PEPPER): string {
  if (!pepper) throw new Error("PASSCODE_PEPPER is not set");
  return scryptSync(digits, `${pepper}:${userId}`, 32).toString("hex");
}

export class PgStore implements Store {
  private pool: pg.Pool;

  constructor(connectionString = process.env.SMOL_DATABASE_URL_AGENT) {
    if (!connectionString) throw new Error("SMOL_DATABASE_URL_AGENT is not set");
    this.pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 15000 });
  }

  async close() {
    await this.pool.end();
  }

  /** Starting the same run twice is harmless. */
  async startRun(req: ChoreRequest, extra: { channel?: string; taskId?: string; traceId?: string } = {}) {
    await this.pool.query(
      `insert into runs (id, user_id, instruction, channel, task_id, mode, trace_id)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (id) do nothing`,
      [req.runId, req.userId, req.instruction, extra.channel ?? null, extra.taskId ?? null, req.mode, extra.traceId ?? null],
    );
  }

  async finishRun(report: Report, scores: { taskCompletion?: number; trustedCompletion?: number; failed?: unknown; traceId?: string } = {}) {
    await this.pool.query(
      `update runs set status = $2, ended_at = now(), task_completion = $3, trusted_completion = $4,
              failed = $5, trace_id = coalesce($6, trace_id) where id = $1`,
      [
        report.runId,
        report.status,
        scores.taskCompletion ?? null,
        scores.trustedCompletion ?? null,
        scores.failed === undefined ? null : JSON.stringify(scores.failed),
        scores.traceId ?? null,
      ],
    );
  }

  /** Open bills due within the next `days` days, soonest first. Overdue ones are included. */
  async dueBills(userId: string | undefined, days = 7): Promise<Bill[]> {
    const r = await this.pool.query(
      `select id, user_id, payee, amount_cents, to_char(due_date, 'YYYY-MM-DD') as due, status, notified_at is not null as notified
         from bills where ($1::text is null or user_id = $1) and status = 'open' and due_date <= current_date + $2::int order by due_date`,
      [userId ?? null, days],
    );
    return r.rows.map((x) => ({ id: Number(x.id), userId: x.user_id, payee: x.payee, amountCents: x.amount_cents, dueDate: x.due, status: x.status, notified: x.notified }));
  }

  /** Adding the same payee and due date again updates the amount, so reading one statement twice is harmless. */
  async upsertBill(userId: string, b: { payee: string; amountCents: number; dueDate: string; source?: string; sourceRef?: string }) {
    await this.pool.query(
      `insert into bills (user_id, payee, amount_cents, due_date, source, source_ref) values ($1, $2, $3, $4, $5, $6)
       on conflict (user_id, payee, due_date) do update set amount_cents = excluded.amount_cents where bills.status = 'open'`,
      [userId, b.payee, b.amountCents, b.dueDate, b.source ?? "seed", b.sourceRef ?? null],
    );
  }

  /** Claims a bill for one run. False when another run already took it, so two schedulers cannot both pay it. */
  async claimBill(billId: number): Promise<boolean> {
    const r = await this.pool.query("update bills set status = 'paying', notified_at = now() where id = $1 and status = 'open' returning id", [billId]);
    return r.rowCount === 1;
  }

  async settleBill(billId: number, status: "paid" | "failed" | "declined" | "open") {
    await this.pool.query("update bills set status = $2 where id = $1", [billId, status]);
  }

  async setViewer(runId: string, urls: { liveUrl?: string; replayUrl?: string }) {
    await this.pool.query("update runs set viewer_url = coalesce($2, viewer_url), replay_url = coalesce($3, replay_url) where id = $1", [runId, urls.liveUrl ?? null, urls.replayUrl ?? null]).catch(() => {});
  }

  /** One line on the user's most recent run, for "how is it going?". */
  /** The user's finished chores, newest first, so one can be done again. */
  async recentRuns(userId: string, limit = 6): Promise<Array<{ id: string; instruction: string; status: string; startedAt: string }>> {
    const r = await this.pool.query("select id, instruction, status, started_at from runs where user_id = $1 and mode = 'live' and status <> 'running' and coalesce(channel, '') <> 'helpers' order by started_at desc limit $2", [userId, limit]);
    return r.rows.map((x) => ({ id: x.id, instruction: x.instruction, status: x.status, startedAt: new Date(x.started_at).toISOString() }));
  }

  async latestRun(userId: string): Promise<string> {
    const r = await this.pool.query(
      `select r.id, r.instruction, r.status, r.started_at, p.receipt_id, p.payee, p.amount_cents,
              (select state from payment_intents i where i.run_id = r.id order by created_at desc limit 1) as gate
         from runs r left join payments p on p.run_id = r.id
        where r.user_id = $1 and coalesce(r.channel, '') <> 'helpers' order by r.started_at desc limit 1`,
      [userId],
    );
    if (r.rowCount === 0) return "No chores yet.";
    const x = r.rows[0];
    const paid = x.receipt_id ? ` Paid ${(x.amount_cents / 100).toFixed(2)} to ${x.payee}, receipt ${x.receipt_id}.` : " Nothing has been paid.";
    return `"${String(x.instruction).slice(0, 80)}" is ${x.status}${x.gate ? `, payment gate: ${x.gate}` : ""}.${paid}`;
  }

  /** Fail-open: a lost step must never stop a chore, so a failed write is logged and dropped. */
  async recordStep(step: Step) {
    const insert = `
      insert into steps (run_id, seq, kind, persona, tool, input, output, verified, primitive)
      select $1, coalesce(max(seq), 0) + 1, $2, $3, $4, $5, $6, $7, $8 from steps where run_id = $1`;
    const args = [
      step.runId,
      step.kind,
      step.persona,
      step.tool ?? null,
      step.input === undefined ? null : JSON.stringify(step.input),
      step.output === undefined ? null : JSON.stringify(step.output),
      step.verified ?? null,
      primitiveOf(step),
    ];
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.pool.query(insert, args);
        return;
      } catch (e) {
        // 23505: two writers picked the same seq. Picking again resolves it.
        if ((e as { code?: string }).code !== "23505" || attempt === 2) {
          console.error(`[store] step for run ${step.runId} was not recorded: ${(e as Error).message}`);
          return;
        }
      }
    }
  }

  async spentTodayCents(userId: string) {
    const r = await this.pool.query("select spent_today_cents($1) as cents", [userId]);
    return r.rows[0].cents as number;
  }

  async saveIntent(i: PaymentIntent) {
    await this.pool.query(
      `insert into payment_intents (id, run_id, user_id, payee, amount_cents, currency, page_url, evidence, instruction, hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (id) do nothing`,
      [i.id, i.runId, i.userId, i.payee, i.amountCents, i.currency, i.pageUrl, i.evidence, i.instruction, i.hash],
    );
  }

  async saveDecision(d: GateDecision) {
    await this.pool.query("update payment_intents set state = $2, reasons = $3 where id = $1", [
      d.intentId,
      d.state,
      JSON.stringify(d.reasons),
    ]);
    if (d.approval) {
      const a = d.approval;
      await this.pool.query(
        `insert into approvals (id, intent_id, intent_hash, method, approved_at, expires_at)
         values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
        [a.id, a.intentId, a.intentHash, a.method, a.approvedAt, a.expiresAt],
      );
    }
  }

  async consumeApproval(approvalId: string, intentHash: string) {
    const r = await this.pool.query("select consume_approval($1, $2) as ok", [approvalId, intentHash]);
    return r.rows[0].ok as boolean;
  }

  /** Refuses a receipt that would take the user over their daily cap. Saving the same run twice is harmless. */
  async saveReceipt(runId: string, receipt: Receipt) {
    const r = await this.pool.query(
      `select record_payment(r.user_id, r.id,
                (select id from payment_intents where run_id = r.id order by created_at desc limit 1),
                $2, $3, $4) as result
         from runs r where r.id = $1`,
      [runId, receipt.receiptId, receipt.payee, receipt.amountCents],
    );
    if (r.rowCount === 0) throw new Error(`run ${runId} does not exist`);
    if (r.rows[0].result === "over_cap") throw new Error(`payment of ${receipt.amountCents} cents is over the daily cap`);
  }

  async findReceipt(runId: string) {
    const r = await this.pool.query("select receipt_id, payee, amount_cents from payments where run_id = $1", [runId]);
    if (r.rowCount === 0) return null;
    const row = r.rows[0];
    return { receiptId: row.receipt_id, payee: row.payee, amountCents: row.amount_cents } satisfies Receipt;
  }

  /** The digits are hashed here and never logged, stored or put in a step. */
  async checkPasscode(userId: string, digits: string) {
    const r = await this.pool.query("select check_passcode($1, $2) as result", [userId, passcodeHash(userId, digits)]);
    return r.rows[0].result as "ok" | "wrong" | "locked";
  }

  async lessonsFor(userId: string) {
    const r = await this.pool.query(
      "select text from suggestions where user_id = $1 and status in ('applied', 'kept') order by created_at",
      [userId],
    );
    return r.rows.map((row) => row.text as string);
  }
}
