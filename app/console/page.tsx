"use client";
import { useCallback, useEffect, useState } from "react";

type Trace = { url?: string; costUsd: number | null; tokensIn: number | null; tokensOut: number | null; seconds: number | null; errors: number; spans: number | null };
type Run = {
  id: string; user_id: string; user_name: string | null; instruction: string; status: string; mode: string; channel: string | null;
  started_at: string; ended_at: string | null; viewer_url: string | null; replay_url: string | null; gate: string | null;
  steps: Record<string, number> | null; payment: { payee: string; cents: number } | null; trace: Trace | null;
};
type Data = {
  at: string; tracerootReachable: boolean;
  models: Array<{ role: string; model: string; isDefault: boolean }>;
  runs: Run[];
  signals: Array<{ id: string; title: string; summary?: string; hits: number | null }>;
};

const ROLE_HELP: Record<string, string> = { talk: "Talks with the user on chat and text", doer: "Drives the browser, and the gatekeeper's objection", voice: "Speaks on phone calls" };
const MODEL_CHOICES = ["gpt-5.4", "gpt-5.4-mini", "gpt-5.5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-4.1"];
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const usd = (n: number | null | undefined) => (n == null ? "–" : `$${n.toFixed(n < 1 ? 3 : 2)}`);
const pillClass = (s: string) => (s === "done" ? "pill succeeded" : s === "failed" ? "pill failed" : "pill");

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
    <main>
      <h1>Console</h1>
      <p className="sub">Owner only.</p>
      <form onSubmit={submit} className="card stack" style={{ marginTop: 20 }}>
        <label className="field">Name<input autoComplete="username" required value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field">Password<input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {error && <p role="alert" style={{ color: "var(--bad)" }}>{error}</p>}
        <button type="submit" disabled={busy}>{busy ? "Checking…" : "Sign in"}</button>
      </form>
    </main>
  );
}

export default function Console() {
  const [data, setData] = useState<Data>();
  const [signedIn, setSignedIn] = useState<boolean>();
  const [error, setError] = useState<string>();
  const [watching, setWatching] = useState<string>();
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

  if (signedIn === false) return <Login onDone={() => void load()} />;
  if (!data) return (<main style={{ maxWidth: 1100 }}><p className="sub">{error ?? "Loading…"}</p></main>);

  const live = data.runs.find((r) => r.id === watching);
  const running = data.runs.filter((r) => r.status === "running").length;
  const spent = data.runs.reduce((n, r) => n + (r.trace?.costUsd ?? 0), 0);

  return (
    <main style={{ maxWidth: 1100 }}>
      <div className="row">
        <div>
          <h1>Console</h1>
          <p className="sub">{running} running · {data.runs.length} recent runs · {usd(spent)} model cost on those · updated {time(data.at)}</p>
        </div>
        <button className="ghost" onClick={signOut}>Sign out</button>
      </div>
      {error && <p role="alert" style={{ color: "var(--bad)", marginTop: 12 }}>{error}</p>}
      {!data.tracerootReachable && <p className="sub" style={{ marginTop: 12 }}>traceroot did not answer, so cost and tokens are missing.</p>}

      <h2>Models</h2>
      <div className="card stack">
        {data.models.map((m) => (
          <div key={m.role} className="row" style={{ flexWrap: "wrap" }}>
            <div style={{ minWidth: 220 }}>
              <strong>{m.role}</strong> <span className="mono">{m.model}</span>{m.isDefault && <span className="sub"> (default)</span>}
              <div className="sub" style={{ fontSize: 13 }}>{ROLE_HELP[m.role]}</div>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input list="models" aria-label={`Model for ${m.role}`} placeholder="model id" value={draft[m.role] ?? ""} onChange={(e) => setDraft({ ...draft, [m.role]: e.target.value })}
                style={{ font: "inherit", padding: "9px 10px", borderRadius: 10, border: 0, boxShadow: "inset 0 0 0 1px var(--line)", width: 180 }} />
              <button onClick={() => saveModel(m.role, draft[m.role] ?? "")} disabled={!draft[m.role]}>Use</button>
              {!m.isDefault && <button className="ghost" onClick={() => saveModel(m.role, null)}>Reset</button>}
            </div>
          </div>
        ))}
        <datalist id="models">{MODEL_CHOICES.map((c) => <option key={c} value={c} />)}</datalist>
        <p className="sub" style={{ fontSize: 13 }}>A change applies to the next model call, within about fifteen seconds. No restart.</p>
      </div>

      {live?.viewer_url && (
        <>
          <h2>Browser of {live.id}</h2>
          <iframe className="viewer" title="Agent browser" src={live.viewer_url} style={{ aspectRatio: "16 / 10" }} />
        </>
      )}

      <h2>Runs</h2>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: "left", color: "var(--muted)" }}>
              <th style={{ padding: "6px 8px" }}>Started</th><th>User</th><th>Chore</th><th>Status</th><th>Gate</th>
              <th title="observe / reason / act / reinforce">O / R / A / Re</th><th>Paid</th><th>Tokens in</th><th>Cost</th><th>Time</th><th></th>
            </tr>
          </thead>
          <tbody>
            {data.runs.map((r) => (
              <tr key={r.id} style={{ borderTop: "1px solid var(--line)", verticalAlign: "top" }}>
                <td style={{ padding: "8px", whiteSpace: "nowrap" }}>{time(r.started_at)}</td>
                <td>{r.user_name ?? r.user_id}</td>
                <td style={{ maxWidth: 340 }}>{r.instruction}<div className="mono sub">{r.id} · {r.mode}{r.channel ? ` · ${r.channel}` : ""}</div></td>
                <td><span className={pillClass(r.status)}>{r.status}</span></td>
                <td className="mono">{r.gate ?? "–"}</td>
                <td className="mono">{r.steps ? `${r.steps.observe ?? 0} / ${r.steps.reason ?? 0} / ${r.steps.act ?? 0} / ${r.steps.reinforce ?? 0}` : "–"}</td>
                <td>{r.payment ? `${usd(r.payment.cents / 100)} to ${r.payment.payee}` : "–"}</td>
                <td className="mono">{r.trace?.tokensIn?.toLocaleString() ?? "–"}</td>
                <td className="mono">{usd(r.trace?.costUsd)}</td>
                <td className="mono">{r.trace?.seconds != null ? `${r.trace.seconds}s` : "–"}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {r.trace?.url && <a href={r.trace.url} target="_blank" rel="noreferrer">trace</a>}
                  {r.viewer_url && <> · <a href="#" onClick={(e) => { e.preventDefault(); setWatching(watching === r.id ? undefined : r.id); }}>{watching === r.id ? "hide" : "watch"}</a></>}
                  {r.replay_url && <> · <a href={r.replay_url} target="_blank" rel="noreferrer">replay</a></>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Open signals from traceroot</h2>
      <div className="card list">
        {data.signals.length === 0
          ? <div>No open signals. Detectors only judge live runs, and only ones that arrive after the detector was created.</div>
          : data.signals.map((s) => <div key={s.id}><strong style={{ color: "var(--fg)" }}>{s.title}</strong>{s.hits != null && ` · ${s.hits} hits`}<br />{s.summary}</div>)}
      </div>
    </main>
  );
}
