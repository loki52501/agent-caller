// One broker per process, shared through globalThis so the chat adapter and the doer reach the same pending requests.
// The adapter registers send/deleteMessage and calls credentialBroker().intercept(...) on every inbound message first.
// A run binds its page hooks (host, fill, step store) only while it waits for the user.
import { createCredentialBroker, type CredentialBroker, type CredentialDeps } from "./broker";

export type CredentialChannel = {
  send(userId: string, text: string): Promise<void>;
  deleteMessage?(ref: unknown): Promise<void>;
};
export type RunHooks = Pick<CredentialDeps, "currentHost" | "fill" | "recordStep">;

type Slot = { channel?: CredentialChannel; broker?: CredentialBroker; runs: Map<string, RunHooks> };

const KEY = Symbol.for("bayline.credential-broker");
const slot = (): Slot => {
  const g = globalThis as { [KEY]?: Slot };
  return (g[KEY] ??= { runs: new Map() });
};

export function setCredentialChannel(channel: CredentialChannel | undefined): void {
  slot().channel = channel;
}

export const hasCredentialChannel = (): boolean => slot().channel !== undefined;

/** A plain message from code to the user (never model text with secrets). Throws when no chat channel is set. */
export async function sendToUser(userId: string, text: string): Promise<void> {
  const c = slot().channel;
  if (!c) throw new Error("no chat channel");
  await c.send(userId, text);
}

export function credentialBroker(): CredentialBroker {
  const s = slot();
  return (s.broker ??= createCredentialBroker({
    send: async (userId, text) => {
      const c = slot().channel;
      if (!c) throw new Error("no chat channel");
      await c.send(userId, text);
    },
    deleteMessage: async (ref) => { await slot().channel?.deleteMessage?.(ref); },
    currentHost: (runId) => hooks(runId).currentHost(runId),
    fill: (req, values) => hooks(req.runId).fill(req, values),
    recordStep: (step) => hooks(step.runId).recordStep(step),
    now: () => Date.now(),
  }));
}

function hooks(runId: string): RunHooks {
  const h = slot().runs.get(runId);
  if (!h) throw new Error("no run bound");
  return h;
}

/** Bind a run's page hooks for the length of one login request. Returns the unbind. */
export function bindRun(runId: string, h: RunHooks): () => void {
  slot().runs.set(runId, h);
  return () => { if (slot().runs.get(runId) === h) slot().runs.delete(runId); };
}
