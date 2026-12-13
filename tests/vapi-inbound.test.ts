import { describe, expect, it } from "vitest";
import { createVapiConfirm, spokenResult } from "../channels/vapi-confirm";
import { createVapiInbound, TURN_TAKING } from "../channels/vapi-inbound";
import { MemoryStore } from "../contracts/fakes";
import { MemoryMemory } from "../contracts/fakes";

function setup(memory = new MemoryMemory()) {
  const started: string[] = [];
  const inbound = createVapiInbound({
    publicBaseUrl: "https://agent.example",
    userForNumber: (n) => (n === "+15550001111" ? "demo" : undefined),
    depsFor: () => ({
      memory,
      startChore: async (instruction) => {
        started.push(instruction);
        return { runId: "run-1" };
      },
      status: async () => "Nothing is running. Most recent: rent is done.",
    }),
    extraTools: { due_bills: { description: "bills", run: async () => "City Gas Company, $23.80, due December 15" } },
  });
  const call = (number: string) => inbound.handle("/api/vapi/inbound", new URLSearchParams(), { message: { type: "assistant-request", call: { customer: { number } } } });
  return { inbound, memory, started, call };
}
type Assistant = { firstMessage: string; server: { url: string }; model: { messages: Array<{ content: string }>; tools: Array<{ function?: { name: string }; server?: { url: string } }> }; stopSpeakingPlan: unknown; firstMessageInterruptionsEnabled: boolean };
const assistantOf = (r: { json: unknown } | undefined) => (r!.json as { assistant: Assistant }).assistant;
const tokenOf = (a: Assistant) => new URL(a.server.url).searchParams;

describe("inbound calls", () => {
  it("refuses a number that is not registered", async () => {
    const t = setup();
    expect((await t.call("+19990000000"))!.json).toEqual({ error: "This number is not set up for this agent." });
  });

  it("answers a registered caller with interruptible turn taking and what is going on", async () => {
    const t = setup();
    const a = assistantOf(await t.call("+15550001111"));
    expect(a.stopSpeakingPlan).toEqual(TURN_TAKING.stopSpeakingPlan);
    expect(a.firstMessageInterruptionsEnabled).toBe(true);
    expect(a.model.messages[0].content).toContain("Most recent: rent is done.");
    expect(a.model.tools.map((x) => x.function?.name).filter(Boolean)).toEqual(expect.arrayContaining(["prepare_request", "start_chore", "add_to_chore", "status", "due_bills"]));
  });

  it("picks up an unanswered question from an earlier call instead of starting over", async () => {
    const memory = new MemoryMemory();
    await memory.appendTurn("demo", { role: "user", channel: "voice", text: "book me movie tickets", at: new Date(Date.now() - 120_000).toISOString() });
    await memory.appendTurn("demo", { role: "agent", channel: "voice", text: "Which movie, and in which city?", at: new Date(Date.now() - 100_000).toISOString() });
    const a = assistantOf(await setup(memory).call("+15550001111"));
    expect(a.firstMessage).toContain("picking up where we left off");
    expect(a.firstMessage).toContain("Which movie, and in which city?");
    expect(a.model.messages[0].content).toContain("Caller (voice): book me movie tickets");
  });

  it("greets normally when the earlier question is old", async () => {
    const memory = new MemoryMemory();
    await memory.appendTurn("demo", { role: "agent", channel: "voice", text: "Which movie?", at: new Date(Date.now() - 3 * 3600_000).toISOString() });
    expect(assistantOf(await setup(memory).call("+15550001111")).firstMessage).toContain("What do you need?");
  });

  it("saves what was said when the call ends, so the next conversation continues from it", async () => {
    const t = setup();
    const a = assistantOf(await t.call("+15550001111"));
    await t.inbound.handle("/api/vapi/events", tokenOf(a), {
      message: { type: "end-of-call-report", artifact: { messages: [{ role: "system", message: "rules" }, { role: "user", message: "pay my gas bill" }, { role: "bot", message: "Starting it. I will call you back to approve." }] } },
    });
    expect((await t.memory.history("demo", 5)).map((x) => [x.role, x.channel, x.text])).toEqual([
      ["user", "voice", "pay my gas bill"],
      ["agent", "voice", "Starting it. I will call you back to approve."],
    ]);
  });

  it("runs a tool call from the call and refuses one with an unknown token", async () => {
    const t = setup();
    const a = assistantOf(await t.call("+15550001111"));
    const toolUrl = new URL(a.model.tools.find((x) => x.function?.name === "start_chore")!.server!.url);
    const body = { message: { type: "tool-calls", toolCallList: [{ id: "c1", function: { name: "start_chore", arguments: { instruction: "pay my gas bill" } } }, { id: "c2", function: { name: "due_bills", arguments: {} } }] } };
    const ok = await t.inbound.handle("/api/vapi/tool", toolUrl.searchParams, body);
    expect(t.started).toEqual(["pay my gas bill"]);
    expect((ok!.json as { results: Array<{ toolCallId: string; result: string }> }).results.map((r) => r.toolCallId)).toEqual(["c1", "c2"]);
    expect((await t.inbound.handle("/api/vapi/tool", new URLSearchParams("token=nope"), body))!.status).toBe(404);
  });
});

describe("calls the agent places", () => {
  it("keeps a result read-out short and points to the chat for the rest", () => {
    const long = "Your chore is finished. Flight lookup completed for San Francisco SFO to Chicago ORD on December 16th. " + "Best balance of fast and cheap among the top options is the 7:05 AM nonstop. ".repeat(6);
    const said = spokenResult(long);
    expect(said.length).toBeLessThan(300);
    expect(said).toMatch(/^Your chore is finished\. Flight lookup completed/);
    expect(said).toMatch(/I sent the full details to your chat\.$/);
    expect(spokenResult("Your chore is finished. Paid $23.80.")).toBe("Your chore is finished. Paid $23.80.");
  });

  it("places the result call with the same interruption settings as an inbound call", async () => {
    const bodies: Array<{ assistant: { firstMessage: string; stopSpeakingPlan: unknown; firstMessageInterruptionsEnabled: boolean } }> = [];
    const fetchFake = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return { ok: true, status: 201, json: async () => ({ id: "c" }) } as Response;
    }) as unknown as typeof fetch;
    const vapi = createVapiConfirm({ store: new MemoryStore(), apiKey: "k", phoneNumberId: "pn", to: "+15550001111", publicBaseUrl: "https://agent.example", fetch: fetchFake });
    expect(await vapi.announce("Your chore is finished. " + "More detail follows here. ".repeat(30))).toBe(true);
    expect(bodies[0].assistant.stopSpeakingPlan).toEqual(TURN_TAKING.stopSpeakingPlan);
    expect(bodies[0].assistant.firstMessageInterruptionsEnabled).toBe(true);
    expect(bodies[0].assistant.firstMessage.length).toBeLessThan(300);
  });
});
