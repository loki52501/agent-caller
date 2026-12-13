import { describe, expect, it } from "vitest";
import { makeConverse, systemPrompt, type Generate } from "../agent/converse";
import { MemoryMemory } from "../contracts/fakes";

type ToolCall = { name: "remember" | "forget" | "start_chore" | "status"; input: Record<string, unknown> };

/** A stand-in model: runs the scripted tool calls, then answers with the scripted text. Records what it was shown. */
function scriptedModel(script: Array<{ calls?: ToolCall[]; text: string }>) {
  const shown: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = [];
  const results: unknown[] = [];
  const generate: Generate = async ({ system, messages, tools }) => {
    shown.push({ system, messages });
    const turn = script[shown.length - 1];
    for (const c of turn.calls ?? []) {
      const t = tools[c.name] as unknown as { execute: (input: unknown, opts: unknown) => Promise<unknown> };
      results.push(await t.execute(c.input, {}));
    }
    return { text: turn.text };
  };
  return { generate, shown, results };
}

function deps(memory = new MemoryMemory()) {
  const started: string[] = [];
  return {
    memory,
    started,
    startChore: async (instruction: string) => {
      started.push(instruction);
      return { runId: "run-7" };
    },
    status: async () => "run-7: waiting for your approval call",
  };
}

describe("converse", () => {
  it("remembers a preference and shows it to the model on the next message, even from a new process", async () => {
    const memory = new MemoryMemory();
    const first = scriptedModel([{ calls: [{ name: "remember", input: { kind: "preference", key: "rent account", value: "pay rent from CoastBank checking" } }], text: "Saved: rent comes from CoastBank checking." }]);
    await makeConverse(first.generate)({ userId: "demo", channel: "telegram", text: "always pay rent from my CoastBank checking" }, deps(memory));

    const second = scriptedModel([{ text: "Starting it." }]);
    await makeConverse(second.generate)({ userId: "demo", channel: "sms", text: "pay my rent" }, deps(memory));
    expect(second.shown[0].system).toContain("rent account: pay rent from CoastBank checking");
    expect(second.shown[0].messages.map((m) => m.content)).toEqual([
      "always pay rent from my CoastBank checking",
      "Saved: rent comes from CoastBank checking.",
      "pay my rent",
    ]);
  });

  it("starts a chore, notes it as the current task, and never does the chore itself", async () => {
    const d = deps();
    const m = scriptedModel([{ calls: [{ name: "start_chore", input: { instruction: "Pay December rent to BayRent" } }], text: "Started. I will call you to approve the payment." }]);
    const reply = await makeConverse(m.generate)({ userId: "demo", channel: "telegram", text: "pay my rent" }, d);
    expect(d.started).toEqual(["Pay December rent to BayRent"]);
    expect(reply).toBe("Started. I will call you to approve the payment.");
    expect((await d.memory.recall("demo")).find((i) => i.kind === "task")?.value).toContain("run run-7");
  });

  it("keeps one user's memory away from another user", async () => {
    const memory = new MemoryMemory();
    await memory.remember("alice", { kind: "fact", key: "landlord", value: "Bayline Property" });
    const m = scriptedModel([{ text: "Hi." }]);
    await makeConverse(m.generate)({ userId: "bob", channel: "telegram", text: "hi" }, deps(memory));
    expect(m.shown[0].system).not.toContain("Bayline Property");
  });

  it("tells the model when memory refuses a secret, and stores nothing", async () => {
    const memory = new MemoryMemory();
    memory.remember = async () => {
      throw new Error("That looks like a secret, so it was not remembered.");
    };
    const m = scriptedModel([{ calls: [{ name: "remember", input: { kind: "fact", key: "bank password", value: "hunter2" } }], text: "I will not keep passwords." }]);
    await makeConverse(m.generate)({ userId: "demo", channel: "telegram", text: "my bank password is hunter2" }, deps(memory));
    expect(m.results[0]).toEqual({ saved: false, reason: "That looks like a secret, so it was not remembered." });
  });

  it("still answers and logs the turn when the model call fails", async () => {
    const d = deps();
    const failing: Generate = async () => {
      throw new Error("model down");
    };
    const reply = await makeConverse(failing)({ userId: "demo", channel: "telegram", text: "status?" }, d);
    expect(reply).toMatch(/send it again/);
    expect((await d.memory.history("demo", 5)).map((t) => t.role)).toEqual(["user", "agent"]);
  });
});

describe("systemPrompt", () => {
  it("tells the model to prepare a request first, to state its assumptions, and shows what is under way", () => {
    const p = systemPrompt([{ kind: "preference", key: "movie seats", value: "back row, aisle", updatedAt: "2026-12-13T00:00:00Z" }], new Date("2026-12-13T12:00:00Z"), "Nothing is running. Most recent: rent is done.");
    expect(p).toContain("call prepare_request");
    expect(p).toContain('beginning "Assumed:"');
    expect(p).toContain("movie seats: back row, aisle");
    expect(p).toContain("Most recent: rent is done.");
  });

  it("says there is nothing yet for a new user", () => {
    expect(systemPrompt([])).toContain("- nothing yet");
  });
});
