import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Step } from "@/contracts/types";
import { createCredentialBroker, valueJs, type CredRequest } from "@/lib/trust/credentials";

const fields = { user: "#u", pass: "#p", submit: "#go" };
const USER = "al ice@x.test";
const PASS = "p@ss w0rd: #$%";
const secrets = [USER, PASS];

function setup(over: { host?: () => Promise<string>; fillOk?: boolean } = {}) {
  let t = 1_000_000;
  const sent: string[] = [];
  const steps: Step[] = [];
  const fills: { req: CredRequest; values: { username: string; password: string } }[] = [];
  const deleted: unknown[] = [];
  const broker = createCredentialBroker({
    send: async (_u, text) => { sent.push(text); },
    deleteMessage: async (ref) => { deleted.push(ref); },
    currentHost: over.host ?? (async () => "bayrent.example"),
    fill: async (req, values) => { fills.push({ req, values: { ...values } }); return over.fillOk ?? true; },
    now: () => t,
    recordStep: (s) => { steps.push(s); },
  });
  const start = () => {
    const p = broker.requestLogin({ runId: "r1", userId: "u1", host: "bayrent.example", fields });
    const code = /LOGIN (\S{4})/.exec(sent[sent.length - 1] ?? "")?.[1] ?? "";
    return { p, code };
  };
  return { broker, sent, steps, fills, deleted, start, advance: (ms: number) => (t += ms) };
}
const reply = (code: string, user = USER, pass = PASS) => `LOGIN ${code}\nuser: ${user}\npass: ${pass}`;
const flush = () => new Promise((r) => setTimeout(r, 0));

let spies: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const noLeak = (...things: unknown[]) => {
  const all = JSON.stringify([things, spies.map((s) => s.mock.calls)]);
  for (const s of secrets) expect(all).not.toContain(JSON.stringify(s).slice(1, -1));
};

describe("credential broker", () => {
  it("sends the exact template", async () => {
    const s = setup();
    const { code } = s.start();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}$/);
    expect(s.sent[0]).toBe(
      `bayrent.example is asking me to log in.
Reply in exactly this format within 5 minutes:

LOGIN ${code}
user: your username
pass: your password

I will type it straight into the page. No AI model sees it. Delete your reply afterwards.`);
  });

  it("fills once with exact values and records a value-free step", async () => {
    const s = setup();
    const { p, code } = s.start();
    const r = s.broker.intercept({ userId: "u1", text: reply(code), ref: "m1" });
    expect(r.consumed).toBe(true);
    await expect(p).resolves.toEqual({ filled: true, reason: "filled" });
    expect(s.fills).toHaveLength(1);
    expect(s.fills[0].values).toEqual({ username: USER, password: PASS });
    expect(s.fills[0].req.fields).toEqual(fields);
    expect(s.deleted).toEqual(["m1"]);
    expect(s.steps).toEqual([{
      runId: "r1", kind: "tool_call", persona: "doer", tool: "credentials_filled",
      input: { host: "bayrent.example", fields: ["#u", "#p", "#go"] },
      output: { filled: true, reason: "filled" },
    }]);
    expect(s.broker.maskSelectors("r1")).toEqual(["#u", "#p"]);
    noLeak(r, s.steps, s.sent);
  });

  it("consumes LOGIN messages (valid, malformed, wrong code) and leaks nothing", async () => {
    const s = setup();
    const { p, code } = s.start();
    const outs = [
      s.broker.intercept({ userId: "u1", text: `LOGIN ${code}\nuser: ${USER}` }),
      s.broker.intercept({ userId: "u1", text: reply("ZZZZ") }),
      s.broker.intercept({ userId: "u1", text: `  ${reply("ZZZZ")}` }),
    ];
    expect(outs.every((o) => o.consumed)).toBe(true);
    expect(outs[0].reply).toBe("That did not match the format. Please send it again.");
    await expect(p).resolves.toEqual({ filled: false, reason: "cancelled" });
    noLeak(outs, s.steps, s.sent, s.fills.length);
    expect(s.fills).toHaveLength(0);
  });

  it("consumes LOGIN with no pending request", () => {
    const s = setup();
    const r = s.broker.intercept({ userId: "u1", text: reply("ABCD") });
    expect(r.consumed).toBe(true);
    noLeak(r);
    expect(s.fills).toHaveLength(0);
  });

  it("wrong code fills nothing", async () => {
    const s = setup();
    const { p, code } = s.start();
    const wrong = code === "AAAA" ? "BBBB" : "AAAA";
    s.broker.intercept({ userId: "u1", text: reply(wrong) });
    await flush();
    expect(s.fills).toHaveLength(0);
    s.broker.intercept({ userId: "u1", text: reply(code) });
    await expect(p).resolves.toMatchObject({ filled: true });
  });

  it("expired code fills nothing", async () => {
    const s = setup();
    const { p, code } = s.start();
    s.advance(5 * 60 * 1000 + 1);
    s.broker.intercept({ userId: "u1", text: reply(code) });
    await expect(p).resolves.toEqual({ filled: false, reason: "expired" });
    expect(s.fills).toHaveLength(0);
  });

  it("times out after 5 minutes", async () => {
    vi.useFakeTimers();
    const s = setup();
    const { p } = s.start();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await expect(p).resolves.toEqual({ filled: false, reason: "expired" });
  });

  it("a reused code fills nothing", async () => {
    const s = setup();
    const { p, code } = s.start();
    s.broker.intercept({ userId: "u1", text: reply(code) });
    await p;
    const r = s.broker.intercept({ userId: "u1", text: reply(code) });
    await flush();
    expect(r.consumed).toBe(true);
    expect(s.fills).toHaveLength(1);
  });

  it("a changed host fills nothing", async () => {
    const s = setup({ host: async () => "evil.example" });
    const { p, code } = s.start();
    s.broker.intercept({ userId: "u1", text: reply(code), ref: "m" });
    await expect(p).resolves.toEqual({ filled: false, reason: "host_changed" });
    expect(s.fills).toHaveLength(0);
    noLeak(s.steps);
  });

  it("reports fill_failed", async () => {
    const s = setup({ fillOk: false });
    const { p, code } = s.start();
    s.broker.intercept({ userId: "u1", text: reply(code) });
    await expect(p).resolves.toEqual({ filled: false, reason: "fill_failed" });
  });

  it("three bad replies cancel", async () => {
    const s = setup();
    const { p } = s.start();
    for (let i = 0; i < 3; i++) s.broker.intercept({ userId: "u1", text: "LOGIN" });
    await expect(p).resolves.toEqual({ filled: false, reason: "cancelled" });
    expect(s.steps[0].output).toEqual({ filled: false, reason: "cancelled" });
  });

  it("does not consume other messages", () => {
    const s = setup();
    s.start();
    for (const text of ["hello", "login abcd", "LOGINX", "please LOGIN"]) {
      expect(s.broker.intercept({ userId: "u1", text })).toEqual({ consumed: false });
    }
  });

  it("the page-side reader masks passwords and filled selectors without writing to the page", () => {
    const js = valueJs({ selectors: () => ["#u"], usernames: [] });
    expect(js).toContain("#u");
    expect(js).toContain("input[type=password]");
    expect(js).not.toMatch(/\.value\s*=[^=]|setAttribute/);
  });
});
