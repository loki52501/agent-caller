// The toolsmith: a second agent that reads this codebase and writes new tools for the doer out of the existing ones.
//   observe   list_primitives, list_files, read_file (read only, secrets and state folders are out of reach)
//   reason    the model decides which calls make the tool
//   act       write_tool: saves a recipe to tools/composed/<name>.json
//   reinforce write_tool answers with what is wrong; the model fixes it and writes again until it is accepted
// It writes data, not code: a recipe can only call the doer's own tools, so the payment gate and the login rules hold.
// The whole run is one traceroot trace (agent span "toolsmith", one tool span per call).
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { COMPOSABLE, loadRecipes, recipeProblems, recipeSchema, type Recipe } from "../lib/agent/doer/composed";
import { model } from "../lib/llm";
import { flushTraces, getCurrentTraceId, initTracing, observe as traced } from "../lib/tracing";
import { toolsByPrimitive } from "./primitives";

const SECRET_PATH = /(^|[\\/])(\.env[^\\/]*|\.wa|\.data|\.git|\.bench|\.remember|\.next|node_modules|logs|vault\.json)([\\/]|$)/i;
const READABLE = /\.(ts|tsx|mjs|md|json|sql)$/i;

/** A path inside the repository that is safe to read, or undefined. */
export function safePath(root: string, rel: string): string | undefined {
  const full = path.resolve(root, rel);
  const inside = path.relative(root, full);
  if (inside.startsWith("..") || path.isAbsolute(inside) || SECRET_PATH.test(inside)) return undefined;
  return full;
}

export type ToolsmithResult = { written?: Recipe; file?: string; summary: string; steps: Array<{ tool: string; primitive: string; ok: boolean }>; traceId?: string };
export type SmithGenerate = (a: { system: string; prompt: string; tools: ReturnType<typeof smithTools>["tools"]; done: () => boolean }) => Promise<{ text: string }>;

const SYSTEM = `You are the toolsmith for a personal agent that does chores in a browser. You add one new tool for it.
A tool is a recipe: 2 to 8 calls to the existing composable tools, with {{param}} placeholders filled in from the tool's parameters.
Work as a loop. Observe: call list_primitives first, and read code with list_files and read_file when you need to know how a tool behaves. Reason: choose the calls. Act: call write_tool. Reinforce: if write_tool returns problems, fix every one and call write_tool again. Stop when it returns written true.
Rules: a recipe that changes the page (goto, fill, select, click) has primitive "act" and must end with observe. A recipe that only reads has primitive "observe". Targets are CSS selectors or params, never page ids like B1. Do not try to compose payments, logins, cards or finish: those stay with the agent. Write one tool, small and general, with a description that says when to use it. When done, reply with one sentence on what the tool does.`;

export function smithTools(root: string, dir: string) {
  const state: { written?: Recipe; file?: string; steps: ToolsmithResult["steps"] } = { steps: [] };
  const step = <I, O>(name: string, primitive: string, fn: (i: I) => Promise<O>) => (input: I) =>
    traced({ name: `tool.${name}`, type: "tool" }, async () => {
      const out = await fn(input).catch((e: Error) => ({ error: e.message }) as O);
      state.steps.push({ tool: name, primitive, ok: !(out as { error?: unknown; written?: boolean }).error && (out as { written?: boolean }).written !== false });
      return out;
    });
  const tools = {
    list_primitives: tool({
      description: "The tools a recipe may call, with their arguments and primitive, plus every tool the agent already has.",
      inputSchema: z.object({}),
      execute: step("list_primitives", "observe", async () => ({ composable: COMPOSABLE, existing: toolsByPrimitive(), composedAlready: (await loadRecipes(dir)).map((r) => ({ name: r.name, description: r.description })) })),
    }),
    list_files: tool({
      description: "List a folder of the codebase, for example lib/agent/doer.",
      inputSchema: z.object({ dir: z.string() }),
      execute: step("list_files", "observe", async ({ dir: d }: { dir: string }) => {
        const full = safePath(root, d);
        if (!full) return { error: "That folder is out of reach." };
        return { files: (await readdir(full, { withFileTypes: true })).filter((e) => !SECRET_PATH.test(e.name)).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).slice(0, 80) };
      }),
    }),
    read_file: tool({
      description: "Read a source file of the codebase (ts, tsx, mjs, md, json, sql). Read only. 8,000 characters from offset.",
      inputSchema: z.object({ file: z.string(), offset: z.number().int().min(0).default(0) }),
      execute: step("read_file", "observe", async ({ file, offset }: { file: string; offset: number }) => {
        const full = safePath(root, file);
        if (!full || !READABLE.test(full)) return { error: "That file is out of reach." };
        const text = await readFile(full, "utf8");
        return { text: text.slice(offset, offset + 8000), more: text.length > offset + 8000 };
      }),
    }),
    write_tool: tool({
      description: "Save the new tool. Returns written true, or the list of problems to fix before writing again.",
      inputSchema: z.object({ recipe: recipeSchema }),
      execute: step("write_tool", "act", async ({ recipe }: { recipe: Recipe }) => {
        const taken = [...Object.values(toolsByPrimitive()).flat(), ...(await loadRecipes(dir)).map((r) => r.name)];
        const problems = recipeProblems(recipe, taken);
        if (problems.length) return { written: false, problems };
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, `${recipe.name}.json`);
        await writeFile(file, `${JSON.stringify(recipe, null, 2)}\n`, "utf8");
        state.written = recipe;
        state.file = file;
        return { written: true, file: path.relative(root, file) };
      }),
    }),
  };
  return { tools, state };
}

const realGenerate: SmithGenerate = async ({ system, prompt, tools, done }) => {
  const r = await generateText({ model: model("doer"), system, prompt, tools, stopWhen: [stepCountIs(16), done] });
  return { text: r.text };
};

/** Ask the toolsmith for one new tool. Nothing is written unless the recipe passes every check. */
export async function runToolsmith(request: string, opts: { root?: string; dir?: string; generate?: SmithGenerate } = {}): Promise<ToolsmithResult> {
  const root = opts.root ?? process.cwd();
  const dir = opts.dir ?? path.join(root, "tools", "composed");
  initTracing();
  try {
    return await traced({ name: "toolsmith", type: "agent" }, async () => {
      const { tools, state } = smithTools(root, dir);
      const { text } = await (opts.generate ?? realGenerate)({ system: SYSTEM, prompt: `Write this tool: ${request}`, tools, done: () => state.written !== undefined });
      const traceId = getCurrentTraceId();
      return { ...(state.written ? { written: state.written, file: state.file } : {}), summary: text.trim() || (state.written ? `Wrote ${state.written.name}.` : "No tool was written."), steps: state.steps, ...(traceId ? { traceId } : {}) };
    });
  } finally {
    await flushTraces();
  }
}
