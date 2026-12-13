"use client";
import { useEffect, useState } from "react";

type Done = { telegramLink?: string; telegramCode: string; agentPhone?: string };

const post = async (url: string, body: unknown) => {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "That did not work. Please try again.");
  return json;
};

export default function Register() {
  const [token, setToken] = useState("");
  const [phoneHint, setPhoneHint] = useState<string>();
  const [invalid, setInvalid] = useState<string>();
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<Done>();
  const [form, setForm] = useState({ code: "", name: "", passcode: "", again: "", cap: "300" });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("invite") ?? "";
    setToken(t);
    fetch(`/api/register/invite?token=${encodeURIComponent(t)}`)
      .then(async (r) => (r.ok ? setPhoneHint((await r.json()).phoneHint) : setInvalid((await r.json()).error ?? "This invite link is not valid.")))
      .catch(() => setInvalid("We could not check this invite. Reload the page."));
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const sendCode = () => run(async () => { await post("/api/register/code", { token }); setCodeSent(true); });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (form.passcode !== form.again) return setError("The two passcodes do not match.");
    void run(async () => setDone(await post("/api/register", { token, code: form.code, name: form.name, passcode: form.passcode, dailyCapUsd: Number(form.cap) })));
  };

  if (invalid) return (<main><h1>Invite not valid</h1><p className="sub">{invalid}</p></main>);
  if (!phoneHint) return (<main><p className="sub">Checking your invite…</p></main>);

  if (done) return (
    <main>
      <h1>You are set up</h1>
      <p className="sub">Your agent will only move money after you approve the exact payment with your passcode.</p>
      <h2>Next</h2>
      <div className="card stack">
        {done.telegramLink
          ? <p><a href={done.telegramLink}>Open Telegram and press Start</a> to connect your chat.</p>
          : <p>In Telegram, send your agent this message: <span className="mono">/start {done.telegramCode}</span></p>}
        {done.agentPhone && <p>Or call your agent at <a href={`tel:${done.agentPhone}`}>{done.agentPhone}</a> from the phone you registered.</p>}
        <p className="sub">Never share your passcode with anyone, including the agent. You only ever type it on your phone keypad during an approval call.</p>
      </div>
    </main>
  );

  return (
    <main>
      <h1>Set up your agent</h1>
      <p className="sub">This invite is for the phone number {phoneHint}.</p>

      <h2>1. Confirm your phone</h2>
      <div className="card stack">
        <p>We will text a six-digit code to {phoneHint}.</p>
        <button type="button" className={codeSent ? "ghost" : ""} onClick={sendCode} disabled={busy}>{codeSent ? "Send a new code" : "Text me a code"}</button>
      </div>

      <form onSubmit={submit}>
        <h2>2. Your details</h2>
        <div className="card stack">
          <label className="field">Code from the text
            <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={form.code} onChange={set("code")} />
          </label>
          <label className="field">Your name
            <input autoComplete="name" maxLength={60} required value={form.name} onChange={set("name")} />
          </label>
          <label className="field">Choose a passcode, 6 to 8 digits
            <input type="password" inputMode="numeric" autoComplete="new-password" pattern="\d{6,8}" maxLength={8} required value={form.passcode} onChange={set("passcode")} />
          </label>
          <label className="field">Type the passcode again
            <input type="password" inputMode="numeric" autoComplete="new-password" pattern="\d{6,8}" maxLength={8} required value={form.again} onChange={set("again")} />
          </label>
          <label className="field">Most the agent may spend in one day, in dollars
            <input type="number" min={0} max={10000} step={1} required value={form.cap} onChange={set("cap")} />
          </label>
          <p className="sub">You type the passcode on your phone keypad to approve each payment. It is stored only as a one-way hash.</p>
        </div>
        {error && <p role="alert" style={{ color: "var(--bad)", marginTop: 12 }}>{error}</p>}
        <div style={{ marginTop: 16 }}><button type="submit" disabled={busy || !codeSent}>{busy ? "Working…" : "Create my account"}</button></div>
      </form>
    </main>
  );
}
