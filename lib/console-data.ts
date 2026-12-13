// What the console shows: runs from Postgres, their cost and tokens from traceroot, open
// signals from traceroot, and the model each role uses.
import pg from "pg";
import { LAYERS, layerOf, layerTimes, type Layer } from "../agent/layers";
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
  // Every step of those runs, for time per layer and the per-tool numbers.
  const ids = runs.rows.map((r) => r.id);
  const steps = (await db().query("select run_id, kind, tool, primitive, at, output::text like '%\"blocked\"%' or output::text like '%\"success\": false%' as bad from steps where run_id = any($1) order by run_id, seq", [ids])).rows;
  const stepsByRun = new Map<string, typeof steps>();
  for (const st of steps) (stepsByRun.get(st.run_id) ?? stepsByRun.set(st.run_id, []).get(st.run_id)!).push(st);
  const tools = new Map<string, { tool: string; layer: Layer; primitive: string; calls: number; bad: number; ms: number }>();
  const totals: Record<Layer, number> = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0 };
  const calls: Record<Layer, number> = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0 };
  const layersOf = new Map<string, Record<Layer, number>>();
  for (const r of runs.rows) {
    const list = stepsByRun.get(r.id) ?? [];
    const t = layerTimes(list, r.started_at);
    layersOf.set(r.id, t);
    for (const l of LAYERS) totals[l] += t[l];
    let prev = new Date(r.started_at).getTime();
    for (const st of list) {
      const layer = layerOf(st);
      calls[layer] += 1;
      const name = st.tool ?? (st.kind === "reasoning" ? "(model turn)" : st.kind);
      const row = tools.get(name) ?? tools.set(name, { tool: name, layer, primitive: st.primitive ?? "act", calls: 0, bad: 0, ms: 0 }).get(name)!;
      const at = new Date(st.at).getTime();
      row.calls += 1;
      row.bad += st.bad ? 1 : 0;
      row.ms += Math.max(0, at - prev);
      prev = at;
    }
  }
  const [channels, turns, tables] = await Promise.all([
    db().query("select coalesce(channel, 'unknown') as channel, count(*)::int as runs, count(*) filter (where status = 'done')::int as done from runs where id = any($1) group by 1 order by 2 desc", [ids]),
    db().query("select channel, role, count(*)::int as n from chat_turns where at > now() - interval '24 hours' group by 1, 2 order by 1, 2"),
    db().query("select relname as name, n_live_tup::int as rows from pg_stat_user_tables where schemaname = 'public' order by n_live_tup desc"),
  ]);
  const durations = runs.rows.filter((r) => r.ended_at).map((r) => new Date(r.ended_at).getTime() - new Date(r.started_at).getTime()).sort((x, y) => x - y);
  const finished = runs.rows.filter((r) => r.status !== "running");

  const bySession = new Map(((traces?.data ?? []) as Trace[]).filter((t) => t.session_id).map((t) => [t.session_id!, t]));
  const chosen = new Map(models.rows.map((m) => [String(m.key).slice(6), String(m.value)]));
  const defaults = modelDefaults();
  return {
    at: new Date().toISOString(),
    kpi: {
      requests: runs.rows.length,
      running: runs.rows.filter((r) => r.status === "running").length,
      donePct: finished.length ? finished.filter((r) => r.status === "done").length / finished.length : null,
      medianMs: durations.length ? durations[Math.floor(durations.length / 2)] : null,
      paidCents: runs.rows.reduce((n, r) => n + (r.payment?.cents ?? 0), 0),
    },
    layers: { ms: totals, calls },
    tools: [...tools.values()].sort((x, y) => y.ms - x.ms),
    channels: channels.rows,
    turns: turns.rows,
    tables: tables.rows,
    models: ROLES.map((role) => ({ role, model: chosen.get(role) ?? defaults[role], isDefault: !chosen.has(role) })),
    runs: runs.rows.map((r) => {
      const t = bySession.get(r.id);
      return {
        ...r,
        layerMs: layersOf.get(r.id),
        trace: t ? { url: t.trace_url, costUsd: t.total_cost ?? null, tokensIn: t.total_input_tokens ?? null, tokensOut: t.total_output_tokens ?? null, seconds: t.duration_ms ? Math.round(t.duration_ms / 1000) : null, errors: t.error_count ?? 0, spans: t.span_count ?? null } : null,
      };
    }),
    signals: ((signals?.data ?? []) as Array<Record<string, unknown>>).slice(0, 20).map((s) => ({ id: s.id ?? s.signal_id, title: s.title ?? s.name, summary: s.summary, hits: s.hit_count ?? null })),
    tracerootReachable: Boolean(traces),
  };
}

/** One run as a timeline: every step with its layer, kind and what went in and came out, cut short. */
export async function runDetail(id: string) {
  const run = (await db().query("select id, user_id, instruction, status, mode, channel, started_at, ended_at, viewer_url from runs where id = $1", [id])).rows[0];
  if (!run) return undefined;
  const steps = (await db().query("select seq, kind, persona, tool, primitive, verified, at, left(input::text, 600) as input, left(output::text, 900) as output from steps where run_id = $1 order by seq", [id])).rows;
  let prev = new Date(run.started_at).getTime();
  return {
    run,
    steps: steps.map((s) => {
      const at = new Date(s.at).getTime();
      const ms = Math.max(0, at - prev);
      const startMs = prev - new Date(run.started_at).getTime();
      prev = at;
      return { ...s, layer: layerOf(s), ms, startMs };
    }),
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
