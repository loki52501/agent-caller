import { describe, expect, it } from "vitest";
import { createTaskQueue, sameChore, type Task } from "../agent/task-queue";

/** A runner whose chores finish only when the test says so. */
function controlled() {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const run = (t: Task) => {
    started.push(t.instruction);
    return new Promise<void>((resolve) => finish.set(t.instruction, resolve));
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { run, started, finish, tick };
}

describe("sameChore", () => {
  it("matches the same request said two ways", () => {
    expect(sameChore("pay my electricity bill", "Please pay the electricity bill now")).toBe(true);
    expect(sameChore("pay my rent", "pay my rent for December through BayRent")).toBe(true);
  });
  it("keeps different chores apart", () => {
    expect(sameChore("pay my electricity bill", "book a dentist appointment")).toBe(false);
    expect(sameChore("pay my electricity bill", "pay my rent")).toBe(false);
  });
  it("treats a different amount or date as a different chore", () => {
    expect(sameChore("pay Bay Power 42.50", "pay Bay Power 61.20")).toBe(false);
    expect(sameChore("book flight on Jan 11", "book flight on Jan 18")).toBe(false);
  });
});

describe("task queue", () => {
  it("runs up to the limit and queues the rest in order", async () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 2, run: c.run });
    expect(q.submit("pay my electricity bill").kind).toBe("started");
    expect(q.submit("book a dentist appointment").kind).toBe("started");
    const third = q.submit("renew the company domain");
    expect(third).toMatchObject({ kind: "queued", position: 1 });
    expect(c.started).toHaveLength(2);
    c.finish.get("pay my electricity bill")!();
    await c.tick();
    expect(c.started).toEqual(["pay my electricity bill", "book a dentist appointment", "renew the company domain"]);
  });

  it("does not start a request that matches one already running, and says which one", () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 2, run: c.run });
    q.submit("pay my electricity bill");
    const again = q.submit("please pay the electricity bill");
    expect(again.kind).toBe("duplicate");
    expect(again.kind === "duplicate" && again.of.instruction).toBe("pay my electricity bill");
    expect(c.started).toEqual(["pay my electricity bill"]);
  });

  it("also catches a match with a chore that is still waiting", () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 1, run: c.run });
    q.submit("pay my electricity bill");
    q.submit("book a dentist appointment");
    expect(q.submit("book the dentist appointment").kind).toBe("duplicate");
  });

  it("starts a second one when the user confirmed they want it", () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 2, run: c.run });
    q.submit("pay my electricity bill");
    expect(q.submit("pay my electricity bill", { again: true }).kind).toBe("started");
    expect(c.started).toHaveLength(2);
  });

  it("allows the same request again once the first has finished", async () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 1, run: c.run });
    q.submit("pay my electricity bill");
    c.finish.get("pay my electricity bill")!();
    await c.tick();
    expect(q.submit("pay my electricity bill").kind).toBe("started");
  });

  it("merges an addition into a chore that is still waiting", () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 1, run: c.run });
    q.submit("pay my electricity bill");
    q.submit("book a flight to Denver on Jan 11");
    const r = q.amend("add one checked bag");
    expect(r?.kind).toBe("merged");
    expect(q.list()[1].instruction).toBe("book a flight to Denver on Jan 11\nAlso: add one checked bag");
    expect(q.list()).toHaveLength(2);
  });

  it("turns an addition to a running chore into a follow-up that runs right after it", async () => {
    const c = controlled();
    const q = createTaskQueue({ maxParallel: 1, run: c.run });
    q.submit("book a flight to Denver on Jan 11");
    q.submit("renew the company domain");
    const r = q.amend("add one checked bag", q.list()[0].id);
    expect(r?.kind).toBe("follow_up");
    c.finish.get("book a flight to Denver on Jan 11")!();
    await c.tick();
    expect(c.started[1]).toContain("add one checked bag");
    expect(c.started).toHaveLength(2);
  });

  it("has nothing to add to when no chore is under way", () => {
    const q = createTaskQueue({ maxParallel: 1, run: async () => {} });
    expect(q.amend("add one checked bag")).toBeUndefined();
  });

  it("keeps going when a chore crashes", async () => {
    const q = createTaskQueue({ maxParallel: 1, run: async (t) => { if (t.instruction === "boom") throw new Error("x"); } });
    q.submit("boom");
    await new Promise((r) => setTimeout(r, 0));
    expect(q.submit("pay my rent").kind).toBe("started");
  });
});
