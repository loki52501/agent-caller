// Pure webhook handlers. Safe to repeat: a settled or unknown token gets a polite hangup and changes nothing.
// The Digits value goes to store.checkPasscode and nowhere else.
import type { Store } from "@/contracts/types";
import { getCall, isOpen, MAX_TRIES } from "./registry";
import { approvalSentence, twimlEmpty, twimlGather, twimlSay } from "./speech";

export type VoiceHandlerDeps = { store: Store; publicBaseUrl: string };
export type VoiceRequest = { token: string | undefined; form: Record<string, string> };
export type VoiceResponse = { status: number; twiml: string };

const ok = (twiml: string): VoiceResponse => ({ status: 200, twiml });
const gone = () => ok(twimlSay("This request is no longer active. Goodbye."));
export const gatherUrl = (base: string, token: string) => `${base.replace(/\/$/, "")}/api/voice/gather?token=${token}`;

export async function onAnswer(req: VoiceRequest, deps: VoiceHandlerDeps): Promise<VoiceResponse> {
  const call = getCall(req.token);
  if (!call || !isOpen(call)) return gone();
  call.state = "gathering";
  return ok(twimlGather(approvalSentence(call.intent), gatherUrl(deps.publicBaseUrl, call.token)));
}

export async function onGather(req: VoiceRequest, deps: VoiceHandlerDeps): Promise<VoiceResponse> {
  const call = getCall(req.token);
  if (!call || !isOpen(call)) return gone();
  const digits = req.form.Digits ?? "";
  if (digits) call.heardDigits = true;
  const verdict = digits ? await deps.store.checkPasscode(call.userId, digits) : "wrong";
  if (!isOpen(call)) return gone();
  if (verdict === "ok") {
    call.settle({ ok: true });
    return ok(twimlSay("Approved. Goodbye."));
  }
  if (verdict === "locked") {
    call.settle({ ok: false, why: "locked" });
    return ok(twimlSay("Too many wrong attempts. This request is locked. Goodbye."));
  }
  call.wrongTries += 1;
  if (call.wrongTries >= MAX_TRIES) {
    call.settle({ ok: false, why: call.heardDigits ? "wrong_passcode" : "no_answer" });
    return ok(twimlSay("Too many wrong attempts. Goodbye."));
  }
  return ok(twimlGather("That passcode was not correct.", gatherUrl(deps.publicBaseUrl, call.token)));
}

const NO_ANSWER = new Set(["no-answer", "busy", "failed", "canceled"]);

export async function onStatus(req: VoiceRequest): Promise<VoiceResponse> {
  const call = getCall(req.token);
  const status = req.form.CallStatus ?? "";
  if (call && isOpen(call)) {
    if (NO_ANSWER.has(status)) call.settle({ ok: false, why: "no_answer" });
    else if (status === "completed") call.settle({ ok: false, why: "declined" });
  }
  return ok(twimlEmpty());
}
