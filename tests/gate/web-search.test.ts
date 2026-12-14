import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "@/contracts/fakes";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { emptyMask } from "@/lib/trust/credentials";

const clicks: string[] = [];
let label = "Buy tickets";
vi.mock("@/lib/notte", () => ({
  notte: () => ({ sessions: { execute: async (_s: string, a: { type: string }) => { clicks.push(a.type); return { success: true, message: "ok" }; } } }),
  stopSession: async () => {},
}));
vi.mock("@/lib/agent/doer/page", async (orig) => ({
  ...(await orig<typeof import("@/lib/agent/doer/page")>()),
  labelFor: async () => label,
  readPage: async () => ({ url: "https://tickets.example/seats", text: "Seat map\nTotal $14.50", amount: null }),
}));

const KEY = "par-secret-key-123";
const hits = [{ url: "https://a.test/x", title: "Dooms showtimes", excerpts: ["Dooms plays at 7pm.", "Back row open."] }, { url: "https://b.test", title: null, excerpts: [] }];

function setup(mode: "live" | "bench" = "live", fetcher?: typeof fetch) {
  const store = new MemoryStore();
  const ctx: DoerCtx = {
    req: { runId: "r1", userId: "kai", instruction: "look it up", workspaceDir: "/nope", mode },
    sessionId: "s1", store, elements: new Map(), vault: { sites: {} }, mask: emptyMask(), fresh: true, searchFetch: fetcher,
  };
  return { store, tools: buildDoerTools(ctx, async () => { throw new Error("no gate"); }) as unknown as Record<string, { execute: (i: object, o: object) => Promise<unknown> }> };
}
const run = (t: { execute: (i: object, o: object) => Promise<unknown> }, input: object) => t.execute(input, { toolCallId: "t", messages: [] });

afterEach(() => { delete process.env.PARALLEL_API_KEY; clicks.length = 0; });

describe("web_search", () => {
  it("is absent without the key", () => {
    expect(setup().tools.web_search).toBeUndefined();
  });

  it("returns parsed title, url and excerpt from the API, and sends the key only as a header", async () => {
    process.env.PARALLEL_API_KEY = KEY;
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ results: hits }), { status: 200 }));
    const { tools, store } = setup("live", fetcher as unknown as typeof fetch);
    const out = await run(tools.web_search, { query: "Dooms movie San Francisco" });
    expect(out).toEqual({ results: [
      { title: "Dooms showtimes", url: "https://a.test/x", excerpt: "Dooms plays at 7pm. Back row open." },
      { title: "https://b.test", url: "https://b.test", excerpt: "" },
    ] });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.parallel.ai/v1/search");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
    expect(JSON.stringify(out) + JSON.stringify(store.steps)).not.toContain(KEY);
  });

  it("never leaks the key through an error", async () => {
    process.env.PARALLEL_API_KEY = KEY;
    const fetcher = async () => { throw new Error(`boom ${KEY}`); };
    const { tools, store } = setup("live", fetcher as unknown as typeof fetch);
    const out = await run(tools.web_search, { query: "anything" });
    expect(JSON.stringify(out) + JSON.stringify(store.steps)).not.toContain(KEY);
  });
});

describe("commit gate on the open web", () => {
  it.each(["Buy tickets", "Register", "Book now", "Reserve a table", "Confirm"])("blocks a %s click in live mode with no approval", async (l) => {
    label = l;
    const { tools } = setup("live");
    const out = (await run(tools.click, { target: "B1" })) as { blocked?: boolean };
    expect(out.blocked).toBe(true);
    expect(clicks.filter((c) => c === "click")).toEqual([]);
  });

  it("blocks Buy tickets and Register in bench mode too", async () => {
    for (const l of ["Buy tickets", "Register"]) {
      label = l;
      expect(((await run(setup("bench").tools.click, { target: "B1" })) as { blocked?: boolean }).blocked).toBe(true);
    }
    expect(clicks.filter((c) => c === "click")).toEqual([]);
  });

  it("lets a plain showtime click through", async () => {
    label = "7:30 pm";
    await run(setup("live").tools.click, { target: "B1" });
    expect(clicks).toEqual(["click"]);
  });
});

describe("a lookup chore", () => {
  it("finishes done with its answer when nothing was proposed or paid", async () => {
    const { buildReport } = await import("@/lib/agent/doer/run");
    const store = new MemoryStore();
    const ctx: DoerCtx = {
      req: { runId: "r2", userId: "kai", instruction: "q", workspaceDir: "/nope", mode: "live" },
      sessionId: "s", store, elements: new Map(), vault: { sites: {} }, mask: emptyMask(),
      finished: { status: "done", summary: "Could not find it; checked https://x.test", ruleChecks: [] },
    };
    const r = await buildReport(ctx);
    expect(r.status).toBe("done");
    expect(r.summary).toBe("Could not find it; checked https://x.test");
  });
});
