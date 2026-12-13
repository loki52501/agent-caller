// Shared by the Next route and the node:http server: signature check, form parse, handler call.
import { onAnswer, onGather, onStatus, type VoiceHandlerDeps } from "./handlers";
import { validSignature } from "./twilio";

export type VoiceReply = { status: number; body: string; contentType: string };
export type RawWebhook = { kind: string; token: string | undefined; path: string; query: string; rawBody: string; signature: string | null };

const text = (status: number, body: string): VoiceReply => ({ status, body, contentType: "text/plain" });

/** Every request must carry a valid Twilio signature. With no auth token configured, all requests are refused. */
export async function dispatchVoice(req: RawWebhook, deps: VoiceHandlerDeps, authToken: string | undefined): Promise<VoiceReply> {
  const form = Object.fromEntries(new URLSearchParams(req.rawBody));
  const base = deps.publicBaseUrl.replace(/\/$/, "");
  if (!authToken) return text(403, "voice webhooks are off: TWILIO_AUTH_TOKEN is not set");
  if (!validSignature(authToken, `${base}${req.path}${req.query}`, form, req.signature)) return text(403, "bad signature");
  const r = { token: req.token, form };
  const out =
    req.kind === "answer" ? await onAnswer(r, deps) : req.kind === "gather" ? await onGather(r, deps) : req.kind === "status" ? await onStatus(r) : undefined;
  return out ? { status: out.status, body: out.twiml, contentType: "text/xml" } : text(404, "not found");
}
