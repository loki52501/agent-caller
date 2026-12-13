// What the console shows: runs from Postgres, their cost and tokens from traceroot, open
// signals from traceroot, and the model each role uses.
import pg from "pg";
import { modelDefaults, ROLES, type Role } from "../agent/model-settings";

let pool: pg.Pool | undefined;
const db = () => (pool ??= new pg.Pool({ connectionString: process.env.SMOL_DATABASE_URL, max: 2, connectionTimeoutMillis: 15000 }));

async function traceroot(path: string): Promise<{ data?: unknown[] } | undefined> {
  const key = process.env.TRACEROOT_API_KEY?.trim();
  if (!key) return undefined;
  const host = process.env.TRACEROOT_HOST_URL ?? "https://app.traceroot.ai";
  const res = await fetch(`${host}/api/v1/public/${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }).catch(() => undefined);
  return res?.ok ? ((await res.json()) as { data?: unknown[] }) : undefined;
}

type Trace = { session_id?: string; trace_url?: string; total_cost?: number; total_input_tokens?: number; total_output_tokens?: number; duration_ms?: number; error_count?: number; span_count?: number };

export async function consoleData() {
  const [runs, models, traces, signals] = await Promise.all([
    db().query(
      `select r.id, r.user_id, u.name as user_name, left(r.instruction, 140) as instruction, r.status, r.mode, r.channel,
              r.started_at, r.ended_at, r.viewer_url, r.replay_url,
              (select state from payment_intents i where i.run_id = r.id order by created_at desc limit 1) as gate,
              (select jsonb_object_agg(primitive, n) from (select coalesce(primitive, 'act') as primitive, count(*) as n from steps where run_id = r.id group by 1) s) as steps,
              (select jsonb_build_object('payee', payee, 'cents', amount_cents) from payments p where p.run_id = r.id) as payment
         from runs r left join users u on u.id = r.user_id
        where r.id not like 't\\_%' order by r.started_at desc limit 40`,
    ),
    db().query("select key, value from settings where key like 'model.%'"),
    traceroot("traces?limit=60"),
    traceroot("signals?status=open"),
  ]);
  const bySession = new Map(((traces?.data ?? []) as Trace[]).filter((t) => t.session_id).map((t) => [t.session_id!, t]));
  const chosen = new Map(models.rows.map((m) => [String(m.key).slice(6), String(m.value)]));
  const defaults = modelDefaults();
  return {
    at: new Date().toISOString(),
    models: ROLES.map((role) => ({ role, model: chosen.get(role) ?? defaults[role], isDefault: !chosen.has(role) })),
    runs: runs.rows.map((r) => {
      const t = bySession.get(r.id);
      return {
        ...r,
        trace: t ? { url: t.trace_url, costUsd: t.total_cost ?? null, tokensIn: t.total_input_tokens ?? null, tokensOut: t.total_output_tokens ?? null, seconds: t.duration_ms ? Math.round(t.duration_ms / 1000) : null, errors: t.error_count ?? 0, spans: t.span_count ?? null } : null,
      };
    }),
    signals: ((signals?.data ?? []) as Array<Record<string, unknown>>).slice(0, 20).map((s) => ({ id: s.id ?? s.signal_id, title: s.title ?? s.name, summary: s.summary, hits: s.hit_count ?? null })),
    tracerootReachable: Boolean(traces),
  };
}

const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:\/-]{1,80}$/;
/** Sets or clears the model for a role. The agent picks it up within about fifteen seconds. */
export async function setModel(role: string, model: string | null) {
  if (!ROLES.includes(role as Role)) throw new Error("unknown role");
  if (model === null || model.trim() === "") return void (await db().query("delete from settings where key = $1", [`model.${role}`]));
  if (!MODEL_ID.test(model.trim())) throw new Error("that does not look like a model id");
  await db().query("insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()", [`model.${role}`, model.trim()]);
}
