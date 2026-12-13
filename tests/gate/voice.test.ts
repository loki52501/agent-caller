import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, intentHash } from "@/contracts/fakes";
import type { PaymentIntent, Step, Store } from "@/contracts/types";
import { dispatchVoice } from "@/lib/channels/voice/dispatch";
import { onAnswer, onGather, onStatus, type VoiceHandlerDeps } from "@/lib/channels/voice/handlers";
import { approvalSentence } from "@/lib/channels/voice/speech";
import { VoiceConfirmer } from "@/lib/trust/confirmers/voice";

const BASE = "https://tunnel.example";
const twilio = { accountSid: "ACtest", authToken: "secret-token", from: "+15550001111" };

function intent(over: Partial<PaymentIntent> = {}): PaymentIntent {
  return {
    id: "i1", runId: "r1", userId: "me", payee: "BayRent", amountCents: 245000, currency: "USD",
    pageUrl: "https://x.test", evidence: "e", instruction: "pay", hash: intentHash("BayRent", 245000, "USD", "r1"),
    createdAt: "2026-12-13T00:00:00Z", ...over,
  };
}

class RecordingStore extends MemoryStore {
  recorded: Step[] = [];
  async recordStep(s: Step) { this.recorded.push(s); return super.recordStep(s); }
}

function setup(opts: { store?: Store; noAnswerMs?: number } = {}) {
  const store = opts.store ?? new MemoryStore();
  if (store instanceof MemoryStore) store.passcodes.set("me", "4821");
  const requests: { url: string; body: URLSearchParams; auth: string }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: new URLSearchParams(init.body as URLSearchParams), auth: (init.headers as Record<string, string>).Authorization });
    return new Response(JSON.stringify({ sid: "CA1" }), { status: 201 });
  }) as unknown as typeof fetch;
  const confirmer = new VoiceConfirmer({ store, twilio, to: "+15559998888", publicBaseUrl: BASE, fetch: fakeFetch, noAnswerMs: opts.noAnswerMs });
  const deps: VoiceHandlerDeps = { store, publicBaseUrl: BASE };
  const start = async (i = intent()) => {
    const before = requests.length;
    const pending = confirmer.confirm(i);
    await vi.waitFor(() => expect(requests.length).toBe(before + 1));
    const token = new URL(requests.at(-1)!.body.get("Url")!).searchParams.get("token")!;
    return { pending, token };
  };
  return { store, deps, requests, start };
}

afterEach(() => vi.useRealTimers());

describe("voice confirmer", () => {
  it("places a call with recording off and a 30s ring, then approves on the right passcode", async () => {
    const { deps, requests, start } = setup();
    const { pending, token } = await start();
    const body = requests[0].body;
    expect(requests[0].url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest/Calls.json");
    expect(body.get("To")).toBe("+15559998888");
    expect(body.get("Record")).toBe("false");
    expect(body.get("Timeout")).toBe("30");

    const answer = await onAnswer({ token, form: {} }, deps);
    expect(answer.twiml).toContain("two thousand four hundred fifty dollars to BayRent.");
    expect(answer.twiml).toContain("Enter your passcode, then press pound, to approve. Or hang up to cancel.");

    const done = await onGather({ token, form: { Digits: "4821" } }, deps);
    expect(done.twiml).toContain("Approved. Goodbye.");
    expect(await pending).toEqual({ ok: true });
  });

  it("a wrong try re-prompts, then the right passcode approves", async () => {
    const { deps, start } = setup();
    const { pending, token } = await start();
    const again = await onGather({ token, form: { Digits: "0000" } }, deps);
    expect(again.twiml).toContain("<Gather");
    await onGather({ token, form: { Digits: "4821" } }, deps);
    expect(await pending).toEqual({ ok: true });
  });

  it("three wrong passcodes do not approve, and a new call reports locked", async () => {
    const { deps, start } = setup();
    const first = await start();
    for (const d of ["1", "2", "3"]) await onGather({ token: first.token, form: { Digits: d } }, deps);
    const r = await first.pending;
    expect(r.ok).toBe(false);

    const second = await start();
    await onGather({ token: second.token, form: { Digits: "4821" } }, deps);
    expect(await second.pending).toEqual({ ok: false, why: "locked" });
  });

  it("silence (voicemail picked up) never approves and refuses as no_answer", async () => {
    const { deps, start } = setup();
    const { pending, token } = await start();
    for (let i = 0; i < 3; i++) await onGather({ token, form: {} }, deps);
    expect(await pending).toEqual({ ok: false, why: "no_answer" });
  });

  it("silence mixed with a wrong passcode still refuses as wrong_passcode", async () => {
    const { deps, start } = setup();
    const { pending, token } = await start();
    await onGather({ token, form: {} }, deps);
    await onGather({ token, form: { Digits: "0000" } }, deps);
    await onGather({ token, form: {} }, deps);
    expect(await pending).toEqual({ ok: false, why: "wrong_passcode" });
  });

  it.each(["no-answer", "busy", "failed", "canceled"])("status %s refuses as no_answer", async (CallStatus) => {
    const { start } = setup();
    const { pending, token } = await start();
    await onStatus({ token, form: { CallStatus } });
    expect(await pending).toEqual({ ok: false, why: "no_answer" });
  });

  it("hanging up before entering a passcode is declined", async () => {
    const { deps, start } = setup();
    const { pending, token } = await start();
    await onAnswer({ token, form: {} }, deps);
    await onStatus({ token, form: { CallStatus: "completed" } });
    expect(await pending).toEqual({ ok: false, why: "declined" });
  });

  it("refuses with no_answer when the timer runs out", async () => {
    vi.useFakeTimers();
    const { start } = setup({ noAnswerMs: 45000 });
    const { pending } = await start();
    await vi.advanceTimersByTimeAsync(45001);
    expect(await pending).toEqual({ ok: false, why: "no_answer" });
  });

  it("an answered call is not cut off by the ring timer, and the passcode still approves", async () => {
    vi.useFakeTimers();
    const { deps, start } = setup({ noAnswerMs: 45000 });
    const { pending, token } = await start();
    await vi.advanceTimersByTimeAsync(20000);
    await onAnswer({ token, form: {} }, deps);
    await vi.advanceTimersByTimeAsync(40000);
    await onGather({ token, form: { Digits: "4821" } }, deps);
    expect(await pending).toEqual({ ok: true });
  });

  it("a failed Twilio REST call refuses with no_answer", async () => {
    const { store } = setup();
    const rejecting = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const c = new VoiceConfirmer({ store, twilio, to: "+1", publicBaseUrl: BASE, fetch: rejecting });
    expect(await c.confirm(intent())).toEqual({ ok: false, why: "no_answer" });
  });

  it("a repeated gather webhook after settlement changes nothing", async () => {
    const { deps, store, start } = setup();
    const { pending, token } = await start();
    await onGather({ token, form: { Digits: "4821" } }, deps);
    expect(await pending).toEqual({ ok: true });
    const replay = await onGather({ token, form: { Digits: "9999" } }, deps);
    expect(replay.twiml).toContain("Goodbye");
    expect(replay.twiml).not.toContain("<Gather");
    await onStatus({ token, form: { CallStatus: "completed" } });
    expect((store as MemoryStore).wrongTries.get("me")).toBe(0);
    expect(await pending).toEqual({ ok: true });
  });

  it("unknown tokens get a polite hangup", async () => {
    const { deps } = setup();
    const r = await onGather({ token: "nope", form: { Digits: "4821" } }, deps);
    expect(r.status).toBe(200);
    expect(r.twiml).toContain("<Hangup/>");
  });
});

describe("webhook signature", () => {
  const sign = (url: string, params: Record<string, string>, key = twilio.authToken) =>
    createHmac("sha1", key).update(Object.keys(params).sort().reduce((a, k) => a + k + params[k], url)).digest("base64");

  it("accepts a valid Twilio signature and rejects bad or missing ones", async () => {
    const { deps, start } = setup();
    const { token } = await start();
    const query = `?token=${token}`;
    const params = { CallSid: "CA1", CallStatus: "ringing" };
    const raw = new URLSearchParams(params).toString();
    const req = (signature: string | null) => ({ kind: "answer", token, path: "/api/voice/answer", query, rawBody: raw, signature });
    const url = `${BASE}/api/voice/answer${query}`;

    expect((await dispatchVoice(req(sign(url, params)), deps, twilio.authToken)).status).toBe(200);
    expect((await dispatchVoice(req(sign(url, params, "other")), deps, twilio.authToken)).status).toBe(403);
    expect((await dispatchVoice(req(null), deps, twilio.authToken)).status).toBe(403);
    expect((await dispatchVoice(req(sign(url, params)), deps, undefined)).status).toBe(403);
    expect((await dispatchVoice(req(sign(url, { ...params, CallStatus: "x" })), deps, twilio.authToken)).status).toBe(403);
  });
});

describe("spoken sentence", () => {
  it("is exactly the template for 245000 cents to BayRent", () => {
    expect(approvalSentence(intent())).toBe("This is your agent. I am about to pay two thousand four hundred fifty dollars to BayRent.");
  });
  it("says cents when non-zero", () => {
    expect(approvalSentence(intent({ amountCents: 100001 }))).toBe("This is your agent. I am about to pay one thousand dollars and one cent to BayRent.");
  });
  it("escapes the payee", () => {
    expect(approvalSentence(intent({ payee: "A&B <x>" }))).toContain("to A&amp;B &lt;x&gt;.");
  });
});

describe("privacy", () => {
  it("never leaks digits into logs, recorded steps, or returned objects", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const store = new RecordingStore();
    const { deps, start } = setup({ store });
    const { pending, token } = await start();
    const out = [
      await onAnswer({ token, form: { CallSid: "CA1" } }, deps),
      await onGather({ token, form: { Digits: "7391" } }, deps),
      await onGather({ token, form: { Digits: "4821" } }, deps),
      await onGather({ token, form: { Digits: "4821" } }, deps),
      await onStatus({ token, form: { CallStatus: "completed" } }),
    ];
    const result = await pending;
    expect(result).toEqual({ ok: true });
    const seen = JSON.stringify([out, result, store.recorded, spies.map((s) => s.mock.calls)]);
    for (const d of ["7391", "4821"]) expect(seen).not.toContain(d);
    spies.forEach((s) => s.mockRestore());
  });
});
