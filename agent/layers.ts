// The four CATS layers, the way the owner's CATScan monitor slices a run:
//   Channel  talking to the person        AI     the model thinking
//   Tools    the browser and the checks   Store  records and vaults
// plus "owner": time spent waiting for the person to answer, which is nobody's fault.
export type Layer = "channel" | "ai" | "tools" | "store" | "owner";
export const LAYERS: Layer[] = ["channel", "ai", "tools", "store", "owner"];

const OWNER = new Set(["confirm", "ask_user", "ask_to_commit", "needs_credentials", "hand_off", "card_handoff"]);
const CHANNEL = new Set(["report_to_user", "credentials_filled", "persona_inbox"]);
const STORE = new Set(["record_receipt", "vault_save", "retry", "lesson"]);
const AI = new Set(["model", "objector"]);

export function layerOf(step: { kind: string; tool?: string | null }): Layer {
  const t = step.tool ?? "";
  if (OWNER.has(t)) return "owner";
  if (CHANNEL.has(t)) return "channel";
  if (STORE.has(t)) return "store";
  if (AI.has(t) || (step.kind === "reasoning" && !t)) return "ai";
  return "tools";
}

/** Time per layer for one run. A step's time is the gap since the step before it. */
export function layerTimes(steps: Array<{ kind: string; tool?: string | null; at: string | Date }>, startedAt?: string | Date): Record<Layer, number> {
  const out: Record<Layer, number> = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0 };
  let prev = startedAt ? new Date(startedAt).getTime() : undefined;
  for (const s of steps) {
    const at = new Date(s.at).getTime();
    if (prev !== undefined) out[layerOf(s)] += Math.max(0, at - prev);
    prev = at;
  }
  return out;
}
