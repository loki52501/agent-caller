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

type Trace = { trace_id?: string; name?: string; trace_start_time?: string; session_id?: string; trace_url?: string; total_cost?: number; total_input_tokens?: number; total_output_tokens?: number; duration_ms?: number; error_count?: number; span_count?: number };

export async function consoleData() {
  const [runs, models, traces, signals] = await Promise.all([
    db().query(
      `select r.id, r.user_id, u.name as user_name, left(r.instruction, 140) as instruction, r.status, r.mode, r.channel,
              r.started_at, r.ended_at, r.viewer_url, r.replay_url,
              (select state from payment_intents i where i.run_id = r.id order by created_at desc limit 1) as gate,
              (select jsonb_object_agg(primitive, n) from (select coalesce(primitive, 'act') as primitive, count(*) as n from steps where run_id = r.id group by 1) s) as steps,
              (select jsonb_build_object('payee', payee, 'cents', amount_cents) from payments p where p.run_id = r.id) as payment,
              -- A payment proposed and not yet decided, on a run still going: the agent is waiting for the user's approval.
              case when r.status = 'running' then (select jsonb_build_object('payee', payee, 'cents', amount_cents, 'since', created_at) from payment_intents i where i.run_id = r.id and i.state = 'proposed' order by created_at desc limit 1) end as waiting,
              (select tool from steps where run_id = r.id order by seq desc limit 1) as last_tool
         from runs r left join users u on u.id = r.user_id
        where r.id not like 't\\_%' order by r.started_at desc limit 40`,
    ),
    db().query("select key, value from settings where key like 'model.%'"),
    traceroot("traces?limit=100"),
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

  // traceroot's traces carry no run id, so a run is matched to the agent trace that started closest to it.
  const all = ((traces?.data ?? []) as Trace[]).filter((t) => t.trace_start_time);
  const used = new Set<string>();
  const bySession = new Map<string, Trace>();
  for (const r of [...runs.rows].sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime())) {
    const start = new Date(r.started_at).getTime();
    const best = all
      .filter((t) => !used.has(t.trace_id ?? "") && Math.abs(new Date(t.trace_start_time!).getTime() - start) < 20_000)
      .sort((a, b) => Math.abs(new Date(a.trace_start_time!).getTime() - start) - Math.abs(new Date(b.trace_start_time!).getTime() - start))[0];
    if (best) { used.add(best.trace_id ?? ""); bySession.set(r.id, best); }
  }
  const chosen = new Map(models.rows.map((m) => [String(m.key).slice(6), String(m.value)]));
  const gate = await db().query("select state, count(*)::int as n from payment_intents where run_id = any($1) group by 1 order by 2 desc", [ids]);
  const defaults = modelDefaults();
  const runList = runs.rows.map((r) => {
    const t = bySession.get(r.id);
    return {
      ...r,
      layerMs: layersOf.get(r.id),
      trace: t ? { id: t.trace_id, url: t.trace_url, costUsd: t.total_cost ?? null, tokensIn: t.total_input_tokens ?? null, tokensOut: t.total_output_tokens ?? null, seconds: t.duration_ms ? Math.round(t.duration_ms / 1000) : null, errors: t.error_count ?? 0, spans: t.span_count ?? null } : null,
    };
  });
  const usage = await aiAndTools(runList).catch(() => undefined);
  return {
    usage,
    gate: gate.rows,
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
    runs: runList,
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

type Span = { span_id: string; parent_span_id?: string | null; name?: string; span_kind?: string; span_start_time?: string; span_end_time?: string; status?: string; model_name?: string | null; cost?: number | null; input_tokens?: number | null; output_tokens?: number | null; metadata?: string | Record<string, unknown> | null; input?: unknown; output?: unknown };

/** Every model call and tool call of one trace, from traceroot: model, tokens, cache, cost and time for each. */
export async function traceDetail(traceId: string) {
  const key = process.env.TRACEROOT_API_KEY?.trim();
  if (!key || !/^[a-f0-9]{16,64}$/.test(traceId)) return undefined;
  const host = process.env.TRACEROOT_HOST_URL ?? "https://app.traceroot.ai";
  const res = await fetch(`${host}/api/v1/public/traces/${traceId}?fields=full`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) }).catch(() => undefined);
  if (!res?.ok) return undefined;
  const body = (await res.json()) as { data?: { spans?: Span[]; trace_start_time?: string; trace_url?: string }; spans?: Span[]; trace_start_time?: string; trace_url?: string };
  const t = body.data ?? body;
  const spans = t.spans ?? [];
  const t0 = Math.min(...spans.map((x) => new Date(x.span_start_time ?? 0).getTime()).filter((n) => n > 0));
  const cut = (v: unknown, n: number) => (v == null ? null : (typeof v === "string" ? v : JSON.stringify(v)).slice(0, n));
  const children = new Set(spans.map((x) => x.parent_span_id).filter(Boolean));
  const byId = new Map(spans.map((x) => [x.span_id, x]));
  const rows = spans
    .filter((x) => x.span_kind === "LLM" || x.span_kind === "TOOL")
    // Leaves only: a model "step" wraps the real call, and a tool is wrapped once by our own step.
    .filter((x) => !children.has(x.span_id) || x.span_kind === "TOOL" && !/^tool\./.test(x.name ?? ""))
    .map((x) => {
      const parse = (m: Span["metadata"]) => (typeof m === "string" ? (() => { try { return JSON.parse(m) as Record<string, unknown>; } catch { return {}; } })() : (m ?? {}));
      const meta = parse(x.metadata);
      // Cache-read counts sit on the step that wraps the model call.
      const parentMeta = parse(byId.get(x.parent_span_id ?? "")?.metadata);
      const numIn = (m: Record<string, unknown>, re: RegExp) => { const k = Object.keys(m).find((key) => re.test(key)); return k && Number.isFinite(Number(m[k])) ? Number(m[k]) : null; };
      const num = (re: RegExp) => numIn(meta, re) ?? numIn(parentMeta, re);
      const start = new Date(x.span_start_time ?? 0).getTime();
      const end = new Date(x.span_end_time ?? x.span_start_time ?? 0).getTime();
      return {
        id: x.span_id,
        kind: x.span_kind === "LLM" ? ("ai" as const) : ("tool" as const),
        name: x.name ?? "",
        startMs: start - t0,
        ms: Math.max(0, end - start),
        status: x.status ?? "",
        model: x.model_name ?? (typeof meta["gen_ai.request.model"] === "string" ? (meta["gen_ai.request.model"] as string) : null),
        tokensIn: x.input_tokens ?? num(/usage\.inputTokens$|input_tokens$/i),
        tokensOut: x.output_tokens ?? num(/usage\.outputTokens$|output_tokens$/i),
        cached: num(/cacheRead|cached/i),
        costUsd: x.cost ?? null,
        input: cut(x.input, 700),
        output: cut(x.output, 900),
      };
    })
    .sort((a, b) => a.startMs - b.startMs);
  const ai = rows.filter((r) => r.kind === "ai");
  return {
    url: t.trace_url,
    spans: rows,
    totals: {
      aiCalls: ai.length,
      toolCalls: rows.length - ai.length,
      aiMs: ai.reduce((n, r) => n + r.ms, 0),
      toolMs: rows.filter((r) => r.kind === "tool").reduce((n, r) => n + r.ms, 0),
      tokensIn: ai.reduce((n, r) => n + (r.tokensIn ?? 0), 0),
      tokensOut: ai.reduce((n, r) => n + (r.tokensOut ?? 0), 0),
      cached: ai.reduce((n, r) => n + (r.cached ?? 0), 0),
      costUsd: ai.reduce((n, r) => n + (r.costUsd ?? 0), 0),
    },
  };
}

// A finished run's trace never changes, so it is fetched once. A running one is refetched.
const detailCache = new Map<string, { at: number; final: boolean; value: Awaited<ReturnType<typeof traceDetail>> }>();
async function cachedDetail(traceId: string, final: boolean) {
  const hit = detailCache.get(traceId);
  if (hit && (hit.final || Date.now() - hit.at < 8000)) return hit.value;
  const value = await traceDetail(traceId).catch(() => undefined);
  if (value) detailCache.set(traceId, { at: Date.now(), final, value });
  return value;
}

const quantile = (xs: number[], q: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] : null);

/** Model calls and tool calls across the most recent runs, from traceroot: what CATScan's Models and Tools screens show. */
export async function aiAndTools(runs: Array<{ id: string; status: string; trace: { id?: string } | null }>, limit = 14) {
  const picked = runs.filter((r) => r.trace?.id).slice(0, limit);
  const details = await Promise.all(picked.map((r) => cachedDetail(r.trace!.id!, r.status !== "running")));
  const models = new Map<string, { model: string; calls: number; tokensIn: number; tokensOut: number; cached: number; costUsd: number; ms: number[]; errors: number }>();
  const tools = new Map<string, { tool: string; calls: number; errors: number; ms: number[] }>();
  let aiMs = 0, toolMs = 0;
  for (const d of details) {
    for (const sp of d?.spans ?? []) {
      if (sp.kind === "ai") {
        const key = sp.model ?? "unknown";
        const m = models.get(key) ?? models.set(key, { model: key, calls: 0, tokensIn: 0, tokensOut: 0, cached: 0, costUsd: 0, ms: [], errors: 0 }).get(key)!;
        m.calls += 1; m.tokensIn += sp.tokensIn ?? 0; m.tokensOut += sp.tokensOut ?? 0; m.cached += sp.cached ?? 0; m.costUsd += sp.costUsd ?? 0; m.ms.push(sp.ms);
        if (sp.status && sp.status !== "OK") m.errors += 1;
        aiMs += sp.ms;
      } else {
        const key = sp.name.replace(/^tool\./, "");
        const t = tools.get(key) ?? tools.set(key, { tool: key, calls: 0, errors: 0, ms: [] }).get(key)!;
        t.calls += 1; t.ms.push(sp.ms);
        if ((sp.status && sp.status !== "OK") || /"blocked"|"success":\s*false/.test(sp.output ?? "")) t.errors += 1;
        toolMs += sp.ms;
      }
    }
  }
  const shape = <T extends { ms: number[] }>(x: T) => {
    const { ms, ...rest } = x;
    return { ...rest, totalMs: ms.reduce((a, b) => a + b, 0), p50: quantile(ms, 0.5), p95: quantile(ms, 0.95) };
  };
  return {
    runsCovered: details.filter(Boolean).length,
    aiMs, toolMs,
    models: [...models.values()].map(shape).sort((a, b) => b.costUsd - a.costUsd),
    tools: [...tools.values()].map(shape).sort((a, b) => b.totalMs - a.totalMs),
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
