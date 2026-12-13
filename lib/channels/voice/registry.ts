// One in-memory state machine per call, keyed by an unguessable token.
// Lives on globalThis so Next route modules and the confirmer share it in one process.
import { randomBytes } from "node:crypto";
import type { ConfirmResult, PaymentIntent } from "@/contracts/types";

export type CallState = "ringing" | "gathering" | "approved" | "wrong_passcode" | "locked" | "no_answer" | "declined";

export type PendingCall = {
  token: string;
  intent: PaymentIntent;
  userId: string;
  state: CallState;
  wrongTries: number;
  /** Whether any keypad digits arrived; three silent prompts mean nobody answered (voicemail), not a wrong passcode. */
  heardDigits?: boolean;
  settle(result: ConfirmResult): void;
};

export const MAX_TRIES = 3;
const RETAIN_MS = 10 * 60_000;

type G = typeof globalThis & { __voiceCalls?: Map<string, PendingCall> };
const calls = (): Map<string, PendingCall> => ((globalThis as G).__voiceCalls ??= new Map());

export const isOpen = (c: PendingCall) => c.state === "ringing" || c.state === "gathering";

export function getCall(token: string | undefined): PendingCall | undefined {
  return token ? calls().get(token) : undefined;
}

/** Registers a call and returns it with the promise that settles once, with the first result. */
export function registerCall(intent: PaymentIntent): { call: PendingCall; result: Promise<ConfirmResult> } {
  const token = randomBytes(24).toString("hex");
  let resolve!: (r: ConfirmResult) => void;
  const result = new Promise<ConfirmResult>((r) => (resolve = r));
  const call: PendingCall = {
    token, intent, userId: intent.userId, state: "ringing", wrongTries: 0,
    settle(r) {
      if (!isOpen(call)) return;
      call.state = r.ok ? "approved" : r.why;
      resolve(r);
      setTimeout(() => calls().delete(token), RETAIN_MS).unref();
    },
  };
  calls().set(token, call);
  return { call, result };
}
