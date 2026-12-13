// The Store and Memory over HTTPS, for code running inside a smol machine.
// Same contracts as PgStore and PgMemory; the work happens in store/rpc-server.ts.
import type { ChatTurn, ChoreRequest, GateDecision, Memory, MemoryItem, PaymentIntent, Receipt, Report, Step, Store } from "../contracts/types";

type Target = "store" | "memory";

function client(url = process.env.STORE_RPC_URL, bearer = process.env.SMOLMACHINES_API_KEY) {
  if (!url) throw new Error("STORE_RPC_URL is not set");
  return async <T>(target: Target, method: string, ...args: unknown[]): Promise<T> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ target, method, args }),
    });
    const body = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { result?: T; error?: string };
    if (!res.ok || body.error) throw new Error(body.error ?? `store rpc failed: HTTP ${res.status}`);
    return body.result as T;
  };
}

export class HttpStore implements Store {
  private call = client();
  close = async () => {};
  startRun = (req: ChoreRequest, extra: { channel?: string; taskId?: string; traceId?: string } = {}) => this.call<void>("store", "startRun", req, extra);
  finishRun = (report: Report, scores: Record<string, unknown> = {}) => this.call<void>("store", "finishRun", report, scores);
  latestRun = (userId: string) => this.call<string>("store", "latestRun", userId);
  /** Fail-open, like PgStore: a lost step must never stop a chore. */
  recordStep = (step: Step) => this.call<void>("store", "recordStep", step).catch((e) => console.error(`[store] step not recorded: ${e.message}`));
  spentTodayCents = (userId: string) => this.call<number>("store", "spentTodayCents", userId);
  saveIntent = (i: PaymentIntent) => this.call<void>("store", "saveIntent", i);
  saveDecision = (d: GateDecision) => this.call<void>("store", "saveDecision", d);
  consumeApproval = (id: string, hash: string) => this.call<boolean>("store", "consumeApproval", id, hash);
  saveReceipt = (runId: string, r: Receipt) => this.call<void>("store", "saveReceipt", runId, r);
  findReceipt = (runId: string) => this.call<Receipt | null>("store", "findReceipt", runId);
  checkPasscode = (userId: string, digits: string) => this.call<"ok" | "wrong" | "locked">("store", "checkPasscode", userId, digits);
  lessonsFor = (userId: string) => this.call<string[]>("store", "lessonsFor", userId);
  setViewer = (runId: string, urls: { liveUrl?: string; replayUrl?: string }) => this.call<void>("store", "setViewer", runId, urls).catch(() => {});
}

export class HttpMemory implements Memory {
  private call = client();
  close = async () => {};
  recall = (userId: string) => this.call<MemoryItem[]>("memory", "recall", userId);
  remember = (userId: string, item: Omit<MemoryItem, "updatedAt">) => this.call<void>("memory", "remember", userId, item);
  forget = (userId: string, kind: MemoryItem["kind"], key: string) => this.call<void>("memory", "forget", userId, kind, key);
  history = (userId: string, limit: number) => this.call<ChatTurn[]>("memory", "history", userId, limit);
  appendTurn = (userId: string, turn: ChatTurn) => this.call<void>("memory", "appendTurn", userId, turn);
}

/** HTTP when STORE_RPC_URL is set (inside a smol machine), Postgres otherwise (a laptop with the tunnel). */
export async function openStore() {
  if (process.env.STORE_RPC_URL) return { store: new HttpStore(), memory: new HttpMemory(), via: "http" as const };
  const [{ PgStore }, { PgMemory }] = await Promise.all([import("./pg"), import("./memory")]);
  return { store: new PgStore(), memory: new PgMemory(), via: "postgres" as const };
}
