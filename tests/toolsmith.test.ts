import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { primitiveOf } from "../agent/primitives";
import { runToolsmith, safePath } from "../agent/toolsmith";
import { composedTool, recipeProblems, withComposed, type Recipe } from "../lib/agent/doer/composed";

const search: Recipe = {
  name: "search_site",
  description: "Open a site, type a query into its search box and submit it, then read the results.",
  primitive: "act",
  params: [{ name: "url", description: "The site's address" }, { name: "box", description: "CSS selector of the search box" }, { name: "query", description: "What to search for" }, { name: "button", description: "CSS selector of the search button" }],
  steps: [{ tool: "goto", args: { url: "{{url}}" } }, { tool: "fill", args: { target: "{{box}}", value: "{{query}}" } }, { tool: "click", args: { target: "{{button}}" } }, { tool: "observe", args: {} }],
};

function fakeBase(over: Record<string, (a: Record<string, string>) => unknown> = {}) {
  const calls: Array<[string, Record<string, string>]> = [];
  const mk = (name: string, out: unknown) => ({ execute: async (a: Record<string, string>) => (calls.push([name, a]), over[name] ? over[name](a) : out) });
  return { calls, base: { goto: mk("goto", { success: true }), fill: mk("fill", { success: true }), click: mk("click", { success: true }), observe: mk("observe", { url: "https://x.example/results" }), select: mk("select", { success: true }), find_pages: mk("find_pages", { pages: [] }) } };
}

describe("recipes", () => {
  it("accepts a recipe that acts and ends by observing", () => expect(recipeProblems(search)).toEqual([]));
  it("says what is wrong", () => {
    expect(recipeProblems({ ...search, steps: search.steps.slice(0, 3) }).join(" ")).toContain("must end with observe");
    expect(recipeProblems({ ...search, primitive: "observe" }).join(" ")).toContain('"act"');
    expect(recipeProblems({ ...search, steps: [{ tool: "propose_payment", args: {} }, ...search.steps] }).join(" ")).toContain("cannot be composed");
    expect(recipeProblems({ ...search, steps: [...search.steps.slice(0, 2), { tool: "click", args: { target: "B1" } }, search.steps[3]] }).join(" ")).toContain("CSS selector");
    expect(recipeProblems(search, ["search_site"]).join(" ")).toContain("already a tool");
  });
  it("runs each step through the base tool and stamps the loop", async () => {
    const f = fakeBase();
    const recorded: unknown[] = [];
    const t = composedTool(search, f.base, (i, o) => void recorded.push(o));
    const out = (await (t.execute as unknown as (a: Record<string, string>, o: unknown) => Promise<{ ok: boolean; loop: Array<{ primitive: string }> }>)({ url: "https://x.example", box: "#q", query: "tents", button: "#go" }, {}));
    expect(f.calls.map((c) => c[0])).toEqual(["goto", "fill", "click", "observe"]);
    expect(f.calls[1][1]).toEqual({ target: "#q", value: "tents" });
    expect(out.loop.map((l) => l.primitive)).toEqual(["act", "act", "act", "reinforce"]);
    expect(primitiveOf({ kind: "tool_call", tool: "search_site" })).toBe("act");
    expect(recorded).toHaveLength(1);
  });
  it("stops where the gate blocks a click", async () => {
    const f = fakeBase({ click: () => ({ blocked: true, message: "commits a payment" }) });
    const t = composedTool(search, f.base);
    const out = await (t.execute as unknown as (a: Record<string, string>, o: unknown) => Promise<{ ok: boolean; failedAt?: number }>)({ url: "u", box: "b", query: "q", button: "#pay" }, {});
    expect(out).toMatchObject({ ok: false, failedAt: 2 });
    expect(f.calls.map((c) => c[0])).toEqual(["goto", "fill", "click"]);
  });
  it("never replaces a built-in tool", async () => {
    const f = fakeBase();
    const all = await withComposed(f.base, { store: { recordStep: async () => {} }, req: { runId: "r" } } as never, [{ ...search, name: "goto_x" }]);
    expect(Object.keys(all)).toContain("goto_x");
    expect(all.goto).toBe(f.base.goto);
  });
});

describe("toolsmith", () => {
  it("cannot read secrets or leave the repository", () => {
    const root = path.resolve("/repo");
    for (const p of [".env", ".env.local", "../x.ts", ".wa/tab/inbox.jsonl", "demo/parabank/vault.json", "node_modules/a/b.ts"]) expect(safePath(root, p)).toBeUndefined();
    expect(safePath(root, "lib/agent/doer/tools.ts")).toBe(path.join(root, "lib", "agent", "doer", "tools.ts"));
  });
  it("loops: a rejected recipe is sent back, the fixed one is written", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "smith-"));
    await mkdir(path.join(root, "lib"), { recursive: true });
    await writeFile(path.join(root, "lib", "a.ts"), "export const a = 1;\n");
    const r = await runToolsmith("search a site", {
      root,
      generate: async ({ tools }) => {
        const call = (t: { execute?: unknown }, a: unknown) => (t.execute as (a: unknown, o: unknown) => Promise<Record<string, unknown>>)(a, {});
        await call(tools.list_primitives, {});
        expect((await call(tools.read_file, { file: "lib/a.ts", offset: 0 })).text).toContain("export const a");
        expect((await call(tools.read_file, { file: ".env", offset: 0 })).error).toBeTruthy();
        const mine = { ...search, name: "find_on_site" };
        const bad = await call(tools.write_tool, { recipe: { ...mine, steps: mine.steps.slice(0, 3) } });
        expect(bad.written).toBe(false);
        expect((await call(tools.write_tool, { recipe: mine })).written).toBe(true);
        return { text: "search_site opens a site and searches it." };
      },
    });
    expect(r.written?.name).toBe("find_on_site");
    expect(r.steps.map((s) => `${s.primitive}:${s.ok}`)).toEqual(["observe:true", "observe:true", "observe:false", "act:false", "act:true"]);
    expect(JSON.parse(await readFile(path.join(root, "tools", "composed", "find_on_site.json"), "utf8")).steps).toHaveLength(4);
  });
});

describe("shipped recipes", () => {
  it("are all valid, and find_flights encodes what it puts in the address", async () => {
    const { loadRecipes } = await import("../lib/agent/doer/composed");
    const recipes = await loadRecipes();
    const ff = recipes.find((r) => r.name === "find_flights")!;
    expect(ff).toBeTruthy();
    const f = fakeBase();
    const t = composedTool(ff, f.base);
    await (t.execute as unknown as (a: Record<string, string>, o: unknown) => Promise<unknown>)({ origin: "San Francisco", destination: "New York & Newark", date: "2026-12-17" }, {});
    expect(f.calls[0][1].url).toContain("from%20San%20Francisco%20to%20New%20York%20%26%20Newark%20on%202026-12-17");
    expect(f.calls.map((c) => c[0])).toEqual(["goto", "observe"]);
  });
});
