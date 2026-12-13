import { describe, expect, it } from "vitest";
import { createLinks } from "../agent/link";

function setup(over: Partial<Parameters<typeof createLinks>[0]> = {}) {
  const sent: Array<[string, string]> = [];
  const stopped: string[] = [];
  const saved: Array<[string, string]> = [];
  let t = 0;
  const links = createLinks({
    send: async (u, text) => (sent.push([u, text]), true),
    profileFor: async () => "prof_1",
    startLogin: async () => ({ sessionId: "s1", viewerUrl: "https://viewer.example/abc" }),
    stopSession: async (id) => void stopped.push(id),
    wallet: { status: async () => ({ status: "not_connected" }), connect: async () => ({ status: "awaiting_connection", connection_url: "https://link.example/w", connection_phrase: "blue fox" }) },
    walletOwner: () => "demo",
    remember: async (_u, k, v) => void saved.push([k, v]),
    now: () => t,
    ...over,
  });
  return { links, sent, stopped, saved, tick: (ms: number) => (t += ms) };
}

describe("link a site", () => {
  it("sends the live link to the user, not to the model, and saves on DONE", async () => {
    const s = setup();
    const told = await s.links.linkSite("u1", "chase.com");
    expect(told).not.toContain("viewer.example");
    expect(s.sent[0][1]).toContain("https://viewer.example/abc");
    expect(await s.links.intercept({ userId: "u1", text: "what is this" })).toEqual({ consumed: false });
    const r = await s.links.intercept({ userId: "u1", text: "Done" });
    expect(r.consumed).toBe(true);
    expect(s.stopped).toEqual(["s1"]);
    expect(s.saved[0][0]).toBe("linked site chase.com");
    expect(await s.links.intercept({ userId: "u1", text: "done" })).toEqual({ consumed: false });
  });
  it("closes the browser when the user has no channel", async () => {
    const s = setup({ send: async () => false });
    expect(await s.links.linkSite("u1", "chase.com")).toContain("nothing was sent");
    expect(s.stopped).toEqual(["s1"]);
  });
  it("does not claim a save after the link closed", async () => {
    const s = setup();
    await s.links.linkSite("u1", "https://chase.com/login");
    s.tick(15 * 60_000);
    expect((await s.links.intercept({ userId: "u1", text: "done" })).reply).toContain("again");
    expect(s.saved).toEqual([]);
  });
  it("refuses plain http and nonsense", async () => {
    const s = setup();
    expect(await s.links.linkSite("u1", "http://chase.com")).toContain("https");
    expect(s.sent).toEqual([]);
  });
});

describe("link a card", () => {
  it("sends the wallet link to the wallet owner only", async () => {
    const s = setup();
    expect(await s.links.linkPayment("demo")).not.toContain("link.example");
    expect(s.sent[0][1]).toContain("https://link.example/w");
    expect(s.sent[0][1]).toContain("blue fox");
    expect(await s.links.linkPayment("u2")).toContain("Nothing was sent");
    expect(s.sent).toHaveLength(1);
  });
  it("sends nothing when the wallet is already linked", async () => {
    const s = setup({ wallet: { status: async () => ({ status: "connected" }), connect: async () => { throw new Error("no"); } } });
    expect(await s.links.linkPayment("demo")).toContain("already linked");
    expect(s.sent).toEqual([]);
  });
});
