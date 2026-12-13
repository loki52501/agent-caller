"use client";
// CATScan: the owner's monitor. Same layout as the Browser_agent monitor it is named after:
// a top bar of screens, the four CATS layers (Channel, AI, Tools, Store) as a live map, and
// every number leading to the runs behind it.
import { useCallback, useEffect, useState } from "react";
import "./console.css";

type Layer = "channel" | "ai" | "tools" | "store" | "owner";
type LayerMs = Record<Layer, number>;
type Trace = { url?: string; costUsd: number | null; tokensIn: number | null; tokensOut: number | null; seconds: number | null; errors: number; spans: number | null };
type Run = {
  id: string; user_id: string; user_name: string | null; instruction: string; status: string; mode: string; channel: string | null;
  started_at: string; ended_at: string | null; viewer_url: string | null; gate: string | null;
  steps: Record<string, number> | null; payment: { payee: string; cents: number } | null; trace: Trace | null; layerMs?: LayerMs;
};
type Data = {
  at: string; tracerootReachable: boolean;
  kpi: { requests: number; running: number; donePct: number | null; medianMs: number | null; paidCents: number };
  layers: { ms: LayerMs; calls: Record<Layer, number> };
  tools: Array<{ tool: string; layer: Layer; primitive: string; calls: number; bad: number; ms: number }>;
  channels: Array<{ channel: string; runs: number; done: number }>;
  turns: Array<{ channel: string; role: string; n: number }>;
  tables: Array<{ name: string; rows: number }>;
  models: Array<{ role: string; model: string; isDefault: boolean }>;
  runs: Run[];
  signals: Array<{ id: string; title: string; summary?: string; hits: number | null }>;
};
type Step = { seq: number; kind: string; persona: string; tool: string | null; primitive: string | null; verified: boolean | null; input: string | null; output: string | null; layer: Layer; ms: number; startMs: number };
type Detail = { run: Run; steps: Step[] };

const LAYER: Record<Layer, { label: string; color: string }> = {
  channel: { label: "Channel", color: "var(--l-channel)" },
  ai: { label: "AI", color: "var(--l-ai)" },
  tools: { label: "Tools", color: "var(--l-tools)" },
  store: { label: "Store", color: "var(--l-store)" },
  owner: { label: "Waiting for you", color: "var(--l-owner)" },
};
const ORDER: Layer[] = ["channel", "ai", "tools", "store", "owner"];
const SCREENS = ["Overview", "Traces", "Models", "Tools", "Channels", "Store"] as const;
type Screen = (typeof SCREENS)[number];
const ROLE_HELP: Record<string, string> = { talk: "Talks with the user on chat and text", doer: "Drives the browser, and the gatekeeper's objection", voice: "Speaks on phone calls" };
const MODEL_CHOICES = ["gpt-5.4", "gpt-5.4-mini", "gpt-5.5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-4.1"];

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dur = (ms: number | null | undefined) => (ms == null ? "–" : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const usd = (n: number | null | undefined) => (n == null ? "–" : `$${n.toFixed(n < 1 ? 3 : 2)}`);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const sum = (m?: LayerMs) => (m ? ORDER.reduce((n, l) => n + m[l], 0) : 0);

function Strip({ ms, thin }: { ms?: LayerMs; thin?: boolean }) {
  const total = sum(ms) || 1;
  return (
    <div className={`strip${thin ? " thin" : ""}`} role="img" aria-label={ms ? ORDER.map((l) => `${LAYER[l].label} ${pct(ms[l] / total)}`).join(", ") : "no steps"}>
      {ms && ORDER.map((l) => (ms[l] > 0 ? (
        <span key={l} className={l === "owner" ? "owner" : ""} style={{ flexGrow: ms[l], flexBasis: 0, background: LAYER[l].color }} title={`${LAYER[l].label}: ${pct(ms[l] / total)} (${dur(ms[l])})`}>
          {!thin && ms[l] / total > 0.09 ? `${LAYER[l].label} ${pct(ms[l] / total)}` : ""}
        </span>
      ) : null))}
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const res = await fetch("/api/console/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, password }) });
    setBusy(false);
    if (res.ok) onDone();
    else setError((await res.json().catch(() => ({}))).error ?? "Sign-in failed.");
  };
  return (
    <div className="cats">
      <form onSubmit={submit} className="sheet pad login">
        <div style={{ fontWeight: 800, fontSize: 18 }}>CAT<b style={{ color: "var(--l-ai)" }}>S</b>can</div>
        <div className="mute">Owner sign-in.</div>
        <label>Name<input className="in" autoComplete="username" required value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Password<input className="in" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {error && <p role="alert" className="err">{error}</p>}
        <div style={{ marginTop: 16 }}><button className="solid" type="submit" disabled={busy}>{busy ? "Checking…" : "Sign in"}</button></div>
      </form>
    </div>
  );
}

function TraceView({ id, onBack }: { id: string; onBack: () => void }) {
  const [d, setD] = useState<Detail>();
  const [sel, setSel] = useState<number>();
  useEffect(() => {
    const load = () => fetch(`/api/console/run?id=${encodeURIComponent(id)}`, { cache: "no-store" }).then(async (r) => r.ok && setD(await r.json())).catch(() => {});
    void load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [id]);
  if (!d) return <p className="mute">Loading the trace…</p>;
  const total = Math.max(1, d.steps.reduce((n, s) => Math.max(n, s.startMs + s.ms), 0));
  const ms = ORDER.reduce((m, l) => ({ ...m, [l]: d.steps.filter((s) => s.layer === l).reduce((n, s) => n + s.ms, 0) }), {} as LayerMs);
  const step = d.steps.find((s) => s.seq === sel);
  const running = d.run.status === "running";
  return (
    <>
      <p><a href="#" onClick={(e) => { e.preventDefault(); onBack(); }}>&lt; Traces</a></p>
      <div className="sheet pad" style={{ marginTop: 8 }}>
        <div style={{ fontWeight: 700 }}>{d.run.instruction}</div>
        <div className="mute mono" style={{ marginTop: 4 }}>{d.run.id} · {d.run.mode} · {d.run.channel ?? "–"} · <span className={`tag ${d.run.status}`}>{d.run.status}</span> · {dur(total)} · {d.steps.length} steps</div>
        <div style={{ marginTop: 12 }}><Strip ms={ms} /></div>
        <div className="legend">{ORDER.map((l) => <span key={l}><i style={{ background: LAYER[l].color }} />{LAYER[l].label} <b>{pct(ms[l] / (sum(ms) || 1))}</b> <span className="mute mono">{dur(ms[l])}</span></span>)}</div>
      </div>

      {d.run.viewer_url && (
        <>
          <h2>Browser</h2>
          {running
            ? <iframe className="view" title="The agent's browser, view only" src={d.run.viewer_url} />
            : <div className="sheet pad mute">This run has ended, so there is no live picture. Live runs are not recorded, because the user may type a card into that browser. Open a run while it is running to watch it.</div>}
        </>
      )}

      <h2>Timeline</h2>
      <div className="sheet timeline">
        {d.steps.map((s) => (
          <div key={s.seq} className={`trow${sel === s.seq ? " sel" : ""}`} onClick={() => setSel(sel === s.seq ? undefined : s.seq)}>
            <div className="label"><span className="mono mute">{s.seq}</span> <b style={{ color: LAYER[s.layer].color }}>{s.tool ?? (s.kind === "reasoning" ? "model turn" : s.kind)}</b> <span className="mute">{s.primitive}</span></div>
            <div className="track"><div className="bar" style={{ left: `${(s.startMs / total) * 100}%`, width: `${Math.max(0.4, (s.ms / total) * 100)}%`, background: LAYER[s.layer].color }} /></div>
            <div className="mono mute" style={{ textAlign: "right" }}>{dur(s.ms)}</div>
          </div>
        ))}
        {d.steps.length === 0 && <div className="pad mute">No steps recorded yet.</div>}
      </div>
      {step && (
        <>
          <h2>Step {step.seq}: {step.tool ?? step.kind} · {step.persona} · {LAYER[step.layer].label}{step.verified != null ? ` · verified ${step.verified}` : ""}</h2>
          <div className="sheet pad" style={{ display: "grid", gap: 10 }}>
            <div><div className="mute" style={{ fontSize: 11, fontWeight: 700 }}>INPUT</div><pre>{step.input ?? "–"}</pre></div>
            <div><div className="mute" style={{ fontSize: 11, fontWeight: 700 }}>RESULT</div><pre>{step.output ?? "–"}</pre></div>
          </div>
        </>
      )}
    </>
  );
}

export default function Console() {
  const [data, setData] = useState<Data>();
  const [signedIn, setSignedIn] = useState<boolean>();
  const [error, setError] = useState<string>();
  const [screen, setScreen] = useState<Screen>("Overview");
  const [open, setOpen] = useState<string>();
  const [draft, setDraft] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const res = await fetch("/api/console/data", { cache: "no-store" }).catch(() => undefined);
    if (!res) return setError("The console server did not answer.");
    if (res.status === 401) return setSignedIn(false);
    if (!res.ok) return setError((await res.json().catch(() => ({}))).error ?? "Could not load.");
    setSignedIn(true);
    setError(undefined);
    setData(await res.json());
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  const saveModel = async (role: string, model: string | null) => {
    const res = await fetch("/api/console/model", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role, model }) });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error ?? "Could not save.");
    setDraft((d) => ({ ...d, [role]: "" }));
    void load();
  };
  const signOut = async () => {
    await fetch("/api/console/logout", { method: "POST" });
    setData(undefined);
    setSignedIn(false);
  };
  const go = (s: Screen) => { setOpen(undefined); setScreen(s); };

  if (signedIn === false) return <Login onDone={() => void load()} />;
  if (!data) return <div className="cats"><div className="cats-body"><p className="mute">{error ?? "Loading…"}</p></div></div>;

  const total = sum(data.layers.ms) || 1;
  const cost = data.runs.reduce((n, r) => n + (r.trace?.costUsd ?? 0), 0);
  const tokensIn = data.runs.reduce((n, r) => n + (r.trace?.tokensIn ?? 0), 0);
  const map: Layer[] = ["channel", "ai", "tools", "store"];

  const traces = (
    <div className="sheet" style={{ overflowX: "auto" }}>
      <table>
        <thead><tr><th>Started</th><th>User</th><th>Chore</th><th>Status</th><th>Gate</th><th>Layers</th><th className="num">Time</th><th className="num">Paid</th><th className="num">Tokens in</th><th className="num">Cost</th><th></th></tr></thead>
        <tbody>
          {data.runs.map((r) => (
            <tr key={r.id} className="click" onClick={() => { setScreen("Traces"); setOpen(r.id); }}>
              <td className="mono">{clock(r.started_at)}</td>
              <td>{r.user_name ?? r.user_id}</td>
              <td style={{ maxWidth: 360 }}>{r.instruction.slice(0, 90)}<div className="mono mute">{r.id} · {r.mode}{r.channel ? ` · ${r.channel}` : ""}</div></td>
              <td><span className={`tag ${r.status}`}>{r.status}</span></td>
              <td className="mono">{r.gate ?? "–"}</td>
              <td><Strip ms={r.layerMs} thin /></td>
              <td className="num mono">{dur(sum(r.layerMs) || null)}</td>
              <td className="num">{r.payment ? usd(r.payment.cents / 100) : "–"}</td>
              <td className="num mono">{r.trace?.tokensIn?.toLocaleString() ?? "–"}</td>
              <td className="num mono">{usd(r.trace?.costUsd)}</td>
              <td onClick={(e) => e.stopPropagation()} style={{ whiteSpace: "nowrap" }}>
                {r.status === "running" && r.viewer_url && <span className="tag running">live</span>} {r.trace?.url && <a href={r.trace.url} target="_blank" rel="noreferrer">traceroot</a>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="cats">
      <div className="cats-top">
        <span className="brand">CAT<b>S</b>can</span>
        {SCREENS.map((s) => <button key={s} className="tab" aria-current={screen === s ? "page" : undefined} onClick={() => go(s)}>{s}</button>)}
        <div className="right">
          <span className="live"><i />live · {clock(data.at)}</span>
          <button className="plain" onClick={signOut}>Sign out</button>
        </div>
      </div>
      <div className="cats-body">
        {error && <p role="alert" className="err">{error}</p>}

        {screen === "Overview" && (
          <>
            <div className="sheet kpis">
              <div className="kpi"><div className="v">{data.kpi.requests}</div><div className="k">Requests</div></div>
              <div className="kpi"><div className="v">{data.kpi.running}</div><div className="k">Running now</div></div>
              <div className="kpi"><div className="v">{data.kpi.donePct == null ? "–" : pct(data.kpi.donePct)}</div><div className="k">Done</div></div>
              <div className="kpi"><div className="v">{dur(data.kpi.medianMs)}</div><div className="k">Median time</div></div>
              <div className="kpi"><div className="v">{usd(cost)}</div><div className="k">Model cost</div></div>
              <div className="kpi"><div className="v">{tokensIn ? `${(tokensIn / 1000).toFixed(0)}k` : "–"}</div><div className="k">Tokens in</div></div>
              <div className="kpi"><div className="v">{usd(data.kpi.paidCents / 100)}</div><div className="k">Paid by the agent</div></div>
            </div>
            {!data.tracerootReachable && <p className="mute" style={{ marginTop: 8 }}>traceroot did not answer, so cost and tokens are missing.</p>}

            <h2>The four layers</h2>
            <div className="map">
              {map.map((l) => (
                <div key={l} className="box" style={{ ["--c" as string]: LAYER[l].color }}>
                  <div className="name">{LAYER[l].label.toUpperCase()}</div>
                  <div className="big">{data.layers.calls[l].toLocaleString()} <span className="sub">steps</span></div>
                  <div className="sub">{pct(data.layers.ms[l] / total)} of time · {dur(data.layers.ms[l])}</div>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 12 }}><Strip ms={data.layers.ms} /></div>
            <div className="legend">
              {ORDER.map((l) => <span key={l}><i style={{ background: LAYER[l].color }} />{LAYER[l].label} <b>{pct(data.layers.ms[l] / total)}</b></span>)}
              <span className="mute">waiting for you: {dur(data.layers.ms.owner)} across {data.layers.calls.owner} approvals and questions</span>
            </div>

            <h2>Recent traces</h2>
            {traces}

            <h2>Open signals from traceroot</h2>
            <div className="sheet pad">
              {data.signals.length === 0
                ? <span className="mute">No open signals. Detectors only judge live runs that arrive after the detector was created.</span>
                : data.signals.map((s) => <div key={s.id} style={{ padding: "6px 0" }}><b>{s.title}</b>{s.hits != null && <span className="mute"> · {s.hits} hits</span>}<div className="mute">{s.summary}</div></div>)}
            </div>
          </>
        )}

        {screen === "Traces" && (open ? <TraceView id={open} onBack={() => setOpen(undefined)} /> : traces)}

        {screen === "Models" && (
          <>
            <h2>Model per role</h2>
            <div className="sheet">
              <table>
                <thead><tr><th>Role</th><th>Model in use</th><th>What it does</th><th>Change</th></tr></thead>
                <tbody>
                  {data.models.map((m) => (
                    <tr key={m.role}>
                      <td><b>{m.role}</b></td>
                      <td className="mono">{m.model}{m.isDefault && <span className="mute"> (default)</span>}</td>
                      <td className="mute">{ROLE_HELP[m.role]}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <input className="in" list="models" aria-label={`Model for ${m.role}`} placeholder="model id" value={draft[m.role] ?? ""} onChange={(e) => setDraft({ ...draft, [m.role]: e.target.value })} />{" "}
                        <button className="solid" onClick={() => saveModel(m.role, draft[m.role] ?? "")} disabled={!draft[m.role]}>Use</button>{" "}
                        {!m.isDefault && <button className="plain" onClick={() => saveModel(m.role, null)}>Reset</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <datalist id="models">{MODEL_CHOICES.map((c) => <option key={c} value={c} />)}</datalist>
            </div>
            <p className="mute" style={{ marginTop: 8 }}>A change applies to the next model call, within about fifteen seconds, with no restart.</p>
            <h2>Cost and tokens by run</h2>
            <div className="sheet">
              <table>
                <thead><tr><th>Run</th><th className="num">Tokens in</th><th className="num">Tokens out</th><th className="num">Cost</th><th className="num">Model time</th><th></th></tr></thead>
                <tbody>
                  {data.runs.filter((r) => r.trace).map((r) => (
                    <tr key={r.id}><td>{r.instruction.slice(0, 70)}<div className="mono mute">{r.id}</div></td><td className="num mono">{r.trace!.tokensIn?.toLocaleString() ?? "–"}</td><td className="num mono">{r.trace!.tokensOut?.toLocaleString() ?? "–"}</td><td className="num mono">{usd(r.trace!.costUsd)}</td><td className="num mono">{dur(r.layerMs?.ai)}</td><td>{r.trace!.url && <a href={r.trace!.url} target="_blank" rel="noreferrer">traceroot</a>}</td></tr>
                  ))}
                  {data.runs.every((r) => !r.trace) && <tr><td colSpan={6} className="mute">No traceroot data matched these runs yet.</td></tr>}
                </tbody>
              </table>
            </div>
          </>
        )}

        {screen === "Tools" && (
          <>
            <h2>Every tool, slowest first</h2>
            <div className="sheet">
              <table>
                <thead><tr><th>Tool</th><th>Layer</th><th>Kind</th><th className="num">Calls</th><th className="num">Blocked or failed</th><th className="num">Total time</th><th className="num">Average</th><th>Share of time</th></tr></thead>
                <tbody>
                  {data.tools.map((t) => (
                    <tr key={t.tool}>
                      <td><b>{t.tool}</b></td>
                      <td><span style={{ color: LAYER[t.layer].color, fontWeight: 700 }}>{LAYER[t.layer].label}</span></td>
                      <td className="mute">{t.primitive}</td>
                      <td className="num mono">{t.calls}</td>
                      <td className="num mono" style={t.bad ? { color: "var(--brick)" } : undefined}>{t.bad || "–"}</td>
                      <td className="num mono">{dur(t.ms)}</td>
                      <td className="num mono">{dur(t.ms / t.calls)}</td>
                      <td><div className="strip thin"><span style={{ flexGrow: t.ms, flexBasis: 0, background: LAYER[t.layer].color }} /><span style={{ flexGrow: Math.max(0, total - t.ms), flexBasis: 0, background: "transparent" }} /></div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {screen === "Channels" && (
          <>
            <h2>Runs by channel</h2>
            <div className="sheet"><table><thead><tr><th>Channel</th><th className="num">Runs</th><th className="num">Done</th></tr></thead><tbody>{data.channels.map((c) => <tr key={c.channel}><td><b>{c.channel}</b></td><td className="num mono">{c.runs}</td><td className="num mono">{c.done}</td></tr>)}</tbody></table></div>
            <h2>Messages in the last 24 hours</h2>
            <div className="sheet"><table><thead><tr><th>Channel</th><th>From</th><th className="num">Messages</th></tr></thead><tbody>
              {data.turns.map((t) => <tr key={t.channel + t.role}><td><b>{t.channel}</b></td><td>{t.role === "user" ? "the user" : "the agent"}</td><td className="num mono">{t.n}</td></tr>)}
              {data.turns.length === 0 && <tr><td colSpan={3} className="mute">No messages yet.</td></tr>}
            </tbody></table></div>
          </>
        )}

        {screen === "Store" && (
          <>
            <h2>Tables</h2>
            <div className="sheet"><table><thead><tr><th>Table</th><th className="num">Rows</th></tr></thead><tbody>{data.tables.map((t) => <tr key={t.name}><td className="mono">{t.name}</td><td className="num mono">{t.rows.toLocaleString()}</td></tr>)}</tbody></table></div>
            <p className="mute" style={{ marginTop: 8 }}>Row counts are Postgres estimates. Store time across recent runs: {dur(data.layers.ms.store)} in {data.layers.calls.store} steps.</p>
          </>
        )}
      </div>
    </div>
  );
}
