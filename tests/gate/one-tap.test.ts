import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/contracts/fakes";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { credentialBroker, emptyMask, setCredentialChannel } from "@/lib/trust/credentials";

const state = { url: "https://eventbrite.com/e/1", text: "Spring meetup. Free.", form: '[["name","Kai"]]', clicks: 0 };
vi.mock("@/lib/notte", () => ({
  notte: () => ({
    sessions: {
      async execute(_id: string, a: { type: string }) {
        if (a.type === "evaluate_js") return { success: true, data: { markdown: JSON.stringify({ url: state.url, text: state.text, amount: null, form: state.form }) } };
        if (a.type === "click") { state.clicks++; return { success: true, message: "ok" }; }
        return { success: true, message: "ok" };
      },
    },
  }),
  stopSession: async () => {},
}));

const REPLY_SECRET = "yes, my number is 555-0199";
const flush = () => new Promise((r) => setTimeout(r, 5));

function useChannel(answer?: string) {
  const sent: string[] = [];
  setCredentialChannel({
    send: async (userId, text) => {
      sent.push(text);
      if (answer !== undefined) setTimeout(() => credentialBroker().intercept({ userId, text: answer }), 0);
    },
  });
  return sent;
}

function setup(mode: "live" | "bench" = "live") {
  const store = new MemoryStore();
  const ctx: DoerCtx = {
    req: { runId: "r1", userId: "kai", instruction: "x", workspaceDir: "/nope", mode },
    sessionId: "s1", store, mask: emptyMask(), vault: { sites: {} }, fresh: true, commitAskTtlMs: 40,
    elements: new Map([["B1", { id: "B1", type: "button", label: "Register" }]]),
  };
  const tools = buildDoerTools(ctx, async () => { throw new Error("no gate"); });
  const call = (name: "click" | "ask_to_commit", input: object) =>
    (tools[name]!.execute as unknown as (i: object, o: object) => Promise<Record<string, unknown>>)(input, { toolCallId: "t", messages: [] });
  return { ctx, store, call, tools };
}
const ASK = { target: "B1", what: "Register for the spring meetup" };

beforeEach(() => { Object.assign(state, { url: "https://eventbrite.com/e/1", text: "Spring meetup. Free.", form: '[["name","Kai"]]', clicks: 0 }); setCredentialChannel(undefined); });
afterEach(() => setCredentialChannel(undefined));

describe("one-tap approval for a commit that moves no money (live)", () => {
  it("blocks a free Register with no approval", async () => {
    const s = setup();
    const r = await s.call("click", { target: "B1" });
    expect(r.blocked).toBe(true);
    expect(state.clicks).toBe(0);
  });

  it("passes exactly once after a YES reply, and sets committed", async () => {
    const s = setup();
    const sent = useChannel("YES");
    expect(await s.call("ask_to_commit", ASK)).toMatchObject({ approved: true });
    expect(sent).toEqual([`Your agent wants to click "Register" on eventbrite.com: Register for the spring meetup. Reply YES to allow once, NO to stop.`]);
    expect((await s.call("click", { target: "B1" })).success).toBe(true);
    expect(s.ctx.committed).toBe(true);
    s.ctx.fresh = true;
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
    expect(state.clicks).toBe(1);
  });

  it("a NO keeps it blocked and tells the model to finish", async () => {
    const s = setup();
    useChannel("no, stop");
    const r = await s.call("ask_to_commit", ASK);
    expect(r.approved).toBe(false);
    expect(String(r.message)).toMatch(/needs_user or refused/);
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
    expect(state.clicks).toBe(0);
  });

  it("no reply in time is a no", async () => {
    const s = setup();
    useChannel();
    expect((await s.call("ask_to_commit", ASK)).approved).toBe(false);
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
  });

  it("a changed form after YES is blocked; restoring it passes", async () => {
    const s = setup();
    useChannel("yes");
    await s.call("ask_to_commit", ASK);
    state.form = '[["name","Kai"],["guests","9"]]';
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
    state.form = '[["name","Kai"]]';
    expect((await s.call("click", { target: "B1" })).success).toBe(true);
  });

  it("another host after YES is blocked", async () => {
    const s = setup();
    useChannel("yes");
    await s.call("ask_to_commit", ASK);
    state.url = "https://evil.example/e/1";
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
  });

  it("money on the page refuses the one-tap path and asks nothing", async () => {
    const s = setup();
    const sent = useChannel("yes");
    state.text = "Spring meetup. Ticket $25.00";
    const r = await s.call("ask_to_commit", ASK);
    expect(r.approved).toBe(false);
    expect(String(r.message)).toMatch(/propose_payment/);
    expect(sent).toEqual([]);
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
  });

  it("no chat channel asks nothing and refuses", async () => {
    const s = setup();
    const r = await s.call("ask_to_commit", ASK);
    expect(r.approved).toBe(false);
    expect((await s.call("click", { target: "B1" })).blocked).toBe(true);
  });

  it("the reply text is in no step and no tool output", async () => {
    const s = setup();
    useChannel(REPLY_SECRET);
    const out = await s.call("ask_to_commit", ASK);
    await s.call("click", { target: "B1" });
    expect(JSON.stringify([out, s.store.steps])).not.toContain("555-0199");
  });

  it("is not offered in bench mode", () => {
    expect(setup("bench").tools.ask_to_commit).toBeUndefined();
  });
});
