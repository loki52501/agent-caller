import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/contracts/fakes";
import { pageSnapshot } from "@/lib/agent/gatekeeper/snapshot";
import { buildReport } from "@/lib/agent/doer/run";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { needsCredentials } from "@/lib/agent/doer/login";
import { readPage } from "@/lib/agent/doer/page";
import { credentialBroker, emptyMask, setCredentialChannel } from "@/lib/trust/credentials";
import { fakePage, PAGE_PASS, PAGE_USER } from "./fake-page";

let page: ReturnType<typeof fakePage>;
vi.mock("@/lib/notte", () => ({ notte: () => ({ sessions: page.sessions }), stopSession: async () => {} }));

const reply = (code: string, u = PAGE_USER, p = PAGE_PASS) => `LOGIN ${code}\nuser: ${u}\npass: ${p}`;
const flush = () => new Promise((r) => setTimeout(r, 5));

/** A chat channel whose "user" answers each request with the given texts, one per tick. */
function useChannel(answer: (code: string) => string[]) {
  const sent: string[] = [];
  const replies: string[] = [];
  setCredentialChannel({
    send: async (userId, text) => {
      sent.push(text);
      const code = /LOGIN (\S{4})/.exec(text)![1];
      for (const t of answer(code)) setTimeout(() => replies.push(credentialBroker().intercept({ userId, text: t }).reply ?? ""), 0);
    },
  });
  return { sent, replies };
}

function setup() {
  const store = new MemoryStore();
  const mask = emptyMask();
  mask.selectors = () => credentialBroker().maskSelectors("r1");
  const ctx: DoerCtx = {
    req: { runId: "r1", userId: "kai", instruction: "x", workspaceDir: "/nope", mode: "bench" },
    sessionId: "s1", store, elements: new Map(), vault: { sites: {} }, mask, loginSettleMs: 0,
  };
  const tools = buildDoerTools(ctx, async () => { throw new Error("no gate"); });
  const call = (name: "observe" | "needs_credentials", input: object) =>
    (tools[name].execute as (i: object, o: object) => Promise<unknown>)(input, { toolCallId: "t", messages: [] });
  return { store, ctx, call };
}
const FIELDS = { userField: "#u", passField: "#p", submit: "#go" };

beforeEach(() => { page = fakePage(); setCredentialChannel(undefined); });
afterEach(() => setCredentialChannel(undefined));

describe("needs_credentials", () => {
  it("a LOGIN message never reaches the model or the store", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    const model = vi.fn();
    // What the chat adapter does with every inbound message: the broker first, the model only for the rest.
    const inbound = (text: string) => {
      const r = credentialBroker().intercept({ userId: "kai", text });
      if (!r.consumed) { model(text); void s.store.recordStep({ runId: "r1", kind: "reasoning", persona: "doer", output: text }); }
    };
    const done = s.call("needs_credentials", FIELDS);
    await flush();
    inbound(reply("ZZZZ"));
    inbound("LOGIN");
    inbound("hello");
    await done;
    expect(model.mock.calls).toEqual([["hello"]]);
    expect(JSON.stringify(s.store.steps)).not.toContain(PAGE_PASS);
    expect(JSON.stringify(model.mock.calls)).not.toContain(PAGE_PASS);
  });

  it("a wrong code fills nothing; three bad replies end the run needs_user", async () => {
    const s = setup();
    const ch = useChannel((code) => Array(3).fill(reply(code === "AAAA" ? "BBBB" : "AAAA")));
    const out = await s.call("needs_credentials", FIELDS);
    expect(out).toEqual({ credentials_filled: false, reason: "cancelled" });
    expect(page.field("u")).toBe("");
    expect(page.field("p")).toBe("");
    expect(page.state.submits).toBe(0);
    expect(ch.replies).toHaveLength(3);
    expect((await buildReport(s.ctx)).status).toBe("needs_user");
  });

  it("a changed host fills nothing", async () => {
    const s = setup();
    useChannel((code) => { page.state.host = "evil.example"; return [reply(code)]; });
    const out = await s.call("needs_credentials", FIELDS);
    expect(out).toEqual({ credentials_filled: false, reason: "host_changed" });
    expect(page.field("u")).toBe("");
    expect(page.field("p")).toBe("");
  });

  it("no chat channel: nothing is asked and the run ends needs_user", async () => {
    const s = setup();
    const out = await s.call("needs_credentials", FIELDS);
    expect(out).toEqual({ credentials_filled: false, reason: "no chat channel" });
    expect(page.field("u")).toBe("");
    const report = await buildReport(s.ctx);
    expect(report.status).toBe("needs_user");
  });

  it("a form with no password field (a booking form) is not a sign-in: nothing is asked and the run goes on", async () => {
    page = fakePage({ noPassword: true });
    const s = setup();
    const { sent } = useChannel(() => []);
    const out = (await s.call("needs_credentials", { userField: "#u", passField: "#note", submit: "#go" })) as { credentials_filled: boolean; reason: string };
    expect(out.credentials_filled).toBe(false);
    expect(out.reason).toMatch(/not a sign-in/);
    expect(sent).toEqual([]);
    expect((await buildReport(s.ctx)).status).not.toBe("needs_user");
  });

  it("refuses the password for a field that is not a password input", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    const out = await s.call("needs_credentials", { userField: "#u", passField: "#note", submit: "#go" });
    expect(out).toEqual({ credentials_filled: false, reason: "fill_failed" });
    expect(page.field("note")).toBe("hello");
    expect(page.field("u")).toBe("");
    expect(page.state.submits).toBe(0);
  });

  it("after a fill the doer's reads contain neither the username nor the password", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    const out = await s.call("needs_credentials", FIELDS);
    expect(out).toEqual({ credentials_filled: true, reason: "filled" });
    // The live page got the real values and the form was submitted.
    expect(page.field("u")).toBe(PAGE_USER);
    expect(page.field("p")).toBe(PAGE_PASS);
    expect(page.state.submits).toBe(1);

    const seen = JSON.stringify([
      await s.call("observe", {}),
      await readPage("s1", s.ctx.mask),
      await pageSnapshot("s1", s.ctx.mask),
      s.store.steps,
    ]);
    for (const secret of [PAGE_USER, PAGE_PASS, "ice@x.test", "w0rd"]) expect(seen).not.toContain(secret);
    expect(seen).toContain("••••");
    // The live page is untouched by the masking.
    expect(page.field("p")).toBe(PAGE_PASS);
    // The note field keeps its real value; only filled and password fields are masked.
    expect(seen).toContain("hello");
  });

  it("blanks the password in page text too, if a page prints it back", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    await s.call("needs_credentials", FIELDS);
    page.state.echo = `\nYour password is ${PAGE_PASS}`;
    const seen = JSON.stringify([await s.call("observe", {}), await readPage("s1", s.ctx.mask), await pageSnapshot("s1", s.ctx.mask)]);
    expect(seen).toContain("Your password is");
    expect(seen).not.toContain(PAGE_PASS);
  });

  it("records only credentials_filled with the host and selectors, and the tool step has no values", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    await s.call("needs_credentials", FIELDS);
    expect(s.store.steps.map((x) => x.tool)).toEqual(["credentials_filled", "needs_credentials"]);
    expect(s.store.steps[0]).toMatchObject({ input: { host: "bayrent.example", fields: ["#u", "#p", "#go"] }, output: { filled: true } });
    expect(s.store.steps[1]).toMatchObject({ input: FIELDS, output: { credentials_filled: true, reason: "filled" } });
    expect(JSON.stringify(s.store.steps)).not.toContain("w0rd");
    expect(JSON.stringify(s.store.steps)).not.toContain("ice@x");
  });

  it("a wrong password asks again, and the third failed sign-in ends the run", async () => {
    page = fakePage({ accept: (_u, p) => p === PAGE_PASS });
    const s = setup();
    let tries = 0;
    useChannel((code) => [reply(code, PAGE_USER, ++tries < 3 ? "wrong-pass" : "still-wrong")]);
    for (let i = 1; i <= 2; i++) {
      const r = await needsCredentials(s.ctx, FIELDS);
      expect(r.credentials_filled).toBe(false);
      expect(r.reason).toMatch(/call needs_credentials again/i);
      expect(s.ctx.loginRefused).toBeUndefined();
    }
    expect(await needsCredentials(s.ctx, FIELDS)).toMatchObject({ credentials_filled: false, reason: "3 sign-in tries did not work" });
    expect(s.ctx.loginRefused).toBeDefined();
  });

  it("a right password after a wrong one signs in", async () => {
    page = fakePage({ accept: (_u, p) => p === PAGE_PASS });
    const s = setup();
    let tries = 0;
    useChannel((code) => [reply(code, PAGE_USER, ++tries === 1 ? "wrong-pass" : PAGE_PASS)]);
    expect((await needsCredentials(s.ctx, FIELDS)).credentials_filled).toBe(false);
    expect((await needsCredentials(s.ctx, FIELDS)).credentials_filled).toBe(true);
  });

  it("a site with a saved login is sent to the login tool, and nobody is asked", async () => {
    const s = setup();
    s.ctx.vault = { sites: { bayrent: { url: "http://bayrent.example", username: "u", password: "p" } } } as never;
    const { sent } = useChannel((code) => [reply(code)]);
    const r = await needsCredentials(s.ctx, FIELDS);
    expect(r).toMatchObject({ credentials_filled: false });
    expect(r.reason).toContain('login with site "bayrent"');
    expect(sent).toEqual([]);
    expect(s.ctx.loginRefused).toBeUndefined();
  });

  it("direct call without a tool wrapper returns only filled and reason", async () => {
    const s = setup();
    useChannel((code) => [reply(code)]);
    expect(await needsCredentials(s.ctx, { userField: "#u", passField: "#p" })).toEqual({ credentials_filled: true, reason: "filled" });
    expect(page.state.submits).toBe(1); // no submit selector: Enter was pressed
  });
});

describe("report status for chores without a payment", () => {
  it("a booking that proposed no payment may finish done; one that proposed a payment needs a verified receipt", async () => {
    const s = setup();
    s.ctx.finished = { status: "done", summary: "Booked Tue 9:30, confirmation BL-1.", ruleChecks: [] };
    expect((await buildReport(s.ctx)).status).toBe("done");
    s.ctx.intent = { payee: "Mission Dental", amountCents: 2500 } as DoerCtx["intent"];
    expect((await buildReport(s.ctx)).status).toBe("failed");
  });
});

describe("assumptions read back", () => {
  it("repeats every Assumed: line of the instruction in the final summary, once", async () => {
    const s = setup();
    s.ctx.req = { ...s.ctx.req, instruction: "Book a cleaning next week.\nAssumed: any weekday morning\nAssumed: Mission Dental, the dentist you used before" };
    s.ctx.finished = { status: "done", summary: "Booked Tue 9:30.", ruleChecks: [] };
    const r = await buildReport(s.ctx);
    expect(r.summary).toContain("any weekday morning");
    expect(r.summary).toContain("Mission Dental, the dentist you used before");
    s.ctx.finished = { status: "done", summary: "Booked Tue 9:30 (assumed any weekday morning; Mission Dental, the dentist you used before).", ruleChecks: [] };
    expect((await buildReport(s.ctx)).summary.match(/any weekday morning/g)).toHaveLength(1);
  });
});
