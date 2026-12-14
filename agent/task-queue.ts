// The task queue. Chores wait here when the runner is full, and a request that looks the
// same as one already waiting or running is not started: the caller is told which one it
// matches, so the agent can ask the user "is this the same chore, or a second one?".
// Two identical "pay my bill" requests must never become two payments by accident.

export type Task<M = unknown> = { id: string; instruction: string; state: "queued" | "running"; submittedAt: number; startedAt?: number; meta?: M };

export type SubmitResult<M = unknown> =
  | { kind: "started"; task: Task<M> }
  | { kind: "queued"; task: Task<M>; position: number }
  | { kind: "duplicate"; of: Task<M> };

const STOP = new Set("a an and the my me i please pls can could you to for of on in at with from this that it is be do now today".split(" "));

/** The words that carry meaning, with numbers kept exact. */
export function keyWords(instruction: string): Set<string> {
  return new Set(
    instruction
      .toLowerCase()
      .replace(/\$\s*/g, "")
      .replace(/[^a-z0-9.\s]/g, " ")
      .split(/\s+/)
      .map((w) => w.replace(/\.+$/, "").replace(/s$/, ""))
      .filter((w) => w && !STOP.has(w)),
  );
}

/** True when two instructions ask for the same thing. Different amounts or dates mean different chores. */
export function sameChore(a: string, b: string, threshold = 0.6): boolean {
  const x = keyWords(a), y = keyWords(b);
  if (x.size === 0 || y.size === 0) return false;
  const numbers = (s: Set<string>) => [...s].filter((w) => /\d/.test(w)).sort().join(",");
  const nx = numbers(x), ny = numbers(y);
  if (nx && ny && nx !== ny) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  // Measured against the shorter request, so "pay my rent" matches "pay my rent for December through BayRent".
  return shared / Math.min(x.size, y.size) >= threshold;
}

export function createTaskQueue<M = unknown>(opts: {
  maxParallel: number; run: (task: Task<M>) => Promise<void>; newId?: () => string; now?: () => number;
  /** What a follow-up keeps of its parent's meta. Default: nothing, so a follow-up never settles its parent's bill. */
  followUpMeta?: (parent: M | undefined) => M | undefined;
}) {
  const tasks: Task<M>[] = [];
  const now = opts.now ?? Date.now;
  let n = 0;
  const newId = opts.newId ?? (() => `task-${now()}-${++n}`);

  function pump() {
    while (tasks.filter((t) => t.state === "running").length < opts.maxParallel) {
      const next = tasks.find((t) => t.state === "queued");
      if (!next) return;
      next.state = "running";
      next.startedAt = now();
      void opts
        .run(next)
        .catch(() => {})
        .finally(() => {
          tasks.splice(tasks.indexOf(next), 1);
          pump();
        });
    }
  }

  /** `again: true` means the user confirmed they want a second one, so the duplicate check is skipped. */
  function submit(instruction: string, o: { again?: boolean; meta?: M } = {}): SubmitResult<M> {
    if (!o.again) {
      const match = tasks.find((t) => sameChore(t.instruction, instruction));
      if (match) return { kind: "duplicate", of: match };
    }
    const task: Task<M> = { id: newId(), instruction, state: "queued", submittedAt: now(), meta: o.meta };
    tasks.push(task);
    pump();
    return task.state === "running" ? { kind: "started", task } : { kind: "queued", task, position: tasks.filter((t) => t.state === "queued").indexOf(task) + 1 };
  }

  /**
   * Adds to a chore that is already under way, without asking the user.
   * A chore still waiting takes the addition into its own instruction. A chore already running
   * cannot be changed mid-flight, so the addition becomes a follow-up that runs right after it.
   * With no id, the most recent chore is used. Returns undefined when nothing is under way.
   */
  function amend(addition: string, taskId?: string): { kind: "merged" | "follow_up"; task: Task<M> } | undefined {
    const target = taskId ? tasks.find((t) => t.id === taskId) : tasks[tasks.length - 1];
    if (!target) return undefined;
    if (target.state === "queued") {
      target.instruction = `${target.instruction}\nAlso: ${addition}`;
      return { kind: "merged", task: target };
    }
    const followUp: Task<M> = { id: newId(), instruction: `Following on from the earlier chore "${target.instruction.slice(0, 200)}" (it may or may not have gone through: look before relying on it): ${addition}`, state: "queued", submittedAt: now(), meta: opts.followUpMeta?.(target.meta) };
    // Right behind its parent, ahead of unrelated chores that were already waiting.
    tasks.splice(tasks.indexOf(target) + 1, 0, followUp);
    pump();
    return { kind: "follow_up", task: followUp };
  }

  /** Drops every chore still waiting. Returns how many. Running ones are for the caller to stop. */
  function cancelQueued(): number {
    const waiting = tasks.filter((t) => t.state === "queued");
    for (const t of waiting) tasks.splice(tasks.indexOf(t), 1);
    return waiting.length;
  }

  return { submit, amend, cancelQueued, list: () => tasks.map((t) => ({ ...t })) };
}
