// Tools composed from existing ones. A recipe is data, not code: a short list of calls to the doer's own tools with
// the recipe's parameters filled in. Because each call goes through the real tool, everything that guards it still
// holds: a click that commits money is still blocked until the gate approves, and every call is still a traced span
// and a recorded step. Recipes are written by the toolsmith (agent/toolsmith.ts) into tools/composed/*.json.
//
// Every recipe is one turn of the loop: observe -> reason (the caller chose it) -> act -> reinforce.
// A recipe that acts must end by observing, so the caller sees whether the action worked.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { registerPrimitive, type Primitive } from "../../../agent/primitives";
import { observe as traced } from "../../tracing";
import type { DoerCtx } from "./tools";

/** The tools a recipe may call, and which primitive each is. Money, logins, cards and finish stay with the doer. */
export const COMPOSABLE: Record<string, { primitive: Primitive; args: string[]; what: string }> = {
  observe: { primitive: "observe", args: [], what: "Read the current page: URL, text, elements and form fields." },
  find_pages: { primitive: "observe", args: [], what: "List pages on the current site that its menus may not link." },
  goto: { primitive: "act", args: ["url"], what: "Open a URL." },
  fill: { primitive: "act", args: ["target", "value"], what: "Type a value into an input. target is a CSS selector." },
  select: { primitive: "act", args: ["target", "option"], what: "Choose a dropdown option by its visible text. target is a CSS selector." },
  click: { primitive: "act", args: ["target"], what: "Click an element. target is a CSS selector. Clicks that commit money stay blocked until a payment is approved." },
};

export const recipeSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{2,40}$/),
  description: z.string().min(20).max(400),
  primitive: z.enum(["observe", "act"]),
  params: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/), description: z.string().min(3).max(200) })).max(6),
  steps: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.string()).default({}) })).min(2).max(8),
});
export type Recipe = z.infer<typeof recipeSchema>;

const USED = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

/** Why a recipe cannot be used, in words the toolsmith can act on. Empty when it is fine. */
export function recipeProblems(input: unknown, taken: string[] = []): string[] {
  const parsed = recipeSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`);
  const r = parsed.data;
  const out: string[] = [];
  if (taken.includes(r.name) || r.name in COMPOSABLE) out.push(`name: "${r.name}" is already a tool. Pick another name.`);
  const params = new Set(r.params.map((p) => p.name));
  const used = new Set<string>();
  r.steps.forEach((s, i) => {
    const base = COMPOSABLE[s.tool];
    if (!base) return void out.push(`steps.${i}: "${s.tool}" cannot be composed. Allowed: ${Object.keys(COMPOSABLE).join(", ")}.`);
    const extra = Object.keys(s.args).filter((k) => !base.args.includes(k));
    const missing = base.args.filter((k) => !(k in s.args));
    if (extra.length || missing.length) out.push(`steps.${i}: ${s.tool} takes exactly {${base.args.join(", ")}}.`);
    for (const v of Object.values(s.args))
      for (const m of v.matchAll(USED)) {
        used.add(m[1]);
        if (!params.has(m[1])) out.push(`steps.${i}: {{${m[1]}}} is not a declared param.`);
      }
    if (["fill", "select", "click"].includes(s.tool) && /^[A-Z]{1,2}\d+$/.test(s.args.target ?? "")) out.push(`steps.${i}: target must be a CSS selector or a param, not a page id like B1 (ids change on every page load).`);
  });
  for (const p of params) if (!used.has(p)) out.push(`params: "${p}" is never used in a step.`);
  const acts = r.steps.some((s) => COMPOSABLE[s.tool]?.primitive === "act");
  if (acts !== (r.primitive === "act")) out.push(`primitive: this recipe ${acts ? "changes the page, so it is" : "only reads, so it is"} "${acts ? "act" : "observe"}".`);
  if (acts && r.steps[r.steps.length - 1].tool !== "observe") out.push("steps: a recipe that acts must end with observe, so the caller can check that the action worked (reinforce).");
  return out;
}

export async function loadRecipes(dir = path.join(process.cwd(), "tools", "composed")): Promise<Recipe[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  const out: Recipe[] = [];
  for (const f of files.filter((x) => x.endsWith(".json")).sort()) {
    const raw = await readFile(path.join(dir, f), "utf8").then(JSON.parse).catch(() => undefined);
    if (raw && recipeProblems(raw, out.map((r) => r.name)).length === 0) out.push(recipeSchema.parse(raw));
  }
  return out;
}

type Exec = (args: Record<string, string>, opts: unknown) => Promise<unknown>;
const failed = (o: unknown) => {
  const r = o as { success?: boolean; ok?: boolean; blocked?: unknown; error?: unknown } | undefined;
  return Boolean(r?.blocked || r?.error || r?.success === false || r?.ok === false);
};

/** One composed tool, running its steps through the base tools. Stops at the first step that fails or is blocked. */
export function composedTool(recipe: Recipe, base: Record<string, { execute?: unknown }>, record?: (input: unknown, output: unknown) => Promise<void> | void) {
  registerPrimitive(recipe.name, recipe.primitive);
  const shape = Object.fromEntries(recipe.params.map((p) => [p.name, z.string().describe(p.description)]));
  return tool({
    description: `${recipe.description} (Composed tool, ${recipe.primitive}: ${recipe.steps.map((s) => s.tool).join(" -> ")}.)`,
    inputSchema: z.object(shape),
    execute: (input: Record<string, string>) =>
      traced({ name: `tool.${recipe.name}`, type: "tool" }, async () => {
        const loop: Array<{ tool: string; primitive: Primitive; ok: boolean }> = [];
        let last: unknown;
        let ok = true;
        for (const [i, s] of recipe.steps.entries()) {
          const run = base[s.tool]?.execute as Exec | undefined;
          if (!run) { ok = false; last = { error: `${s.tool} is not available in this run.` }; break; }
          // A value placed inside a larger address is encoded; a value that is the whole argument goes in as given.
          const args = Object.fromEntries(Object.entries(s.args).map(([k, v]) => [k, v.replace(USED, (m, p: string) => (k === "url" && v.trim() !== m ? encodeURIComponent(input[p] ?? "") : input[p] ?? ""))]));
          last = await run(args, { toolCallId: `${recipe.name}.${i}`, messages: [] });
          const good = !failed(last);
          // The closing observe of a recipe that acted is the check on that action.
          const closing = recipe.primitive === "act" && i === recipe.steps.length - 1 && s.tool === "observe";
          loop.push({ tool: s.tool, primitive: closing ? "reinforce" : COMPOSABLE[s.tool].primitive, ok: good });
          if (!good) { ok = false; break; }
        }
        const output = { ok, loop, ...(ok ? { page: last } : { failedAt: loop.length - 1, result: last }) };
        await record?.(input, { ok, loop });
        return output;
      }),
  });
}

/** The doer's tools plus every valid recipe in tools/composed. A recipe never replaces a built-in tool. */
export async function withComposed<T extends Record<string, { execute?: unknown }>>(base: T, ctx: Pick<DoerCtx, "store" | "req">, recipes?: Recipe[]): Promise<T> {
  const out: Record<string, unknown> = { ...base };
  for (const r of recipes ?? (await loadRecipes())) {
    if (r.name in base) continue;
    out[r.name] = composedTool(r, base, (input, output) => ctx.store.recordStep({ runId: ctx.req.runId, kind: "tool_call", persona: "doer", tool: r.name, input, output }));
  }
  return out as T;
}
