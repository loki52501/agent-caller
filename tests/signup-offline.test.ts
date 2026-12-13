import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RegistrationFailed, type Accounts } from "../accounts/service";
import { createSmsInbound } from "../channels/sms-inbound";
import { createVapiSignup } from "../channels/vapi-signup";

/** Stand-in accounts: one invited phone, and a record of what was registered. */
function fakeAccounts(invited: string[]) {
  const registered: Array<{ phone: string; name: string; passcode: string; dailyCapUsd: number }> = [];
  const accounts = {
    hasInviteFor: async (p: string) => invited.includes(p),
    createInvite: async (p: string) => { invited.push(p); return { token: "t", phone: p }; },
    registerVerifiedPhone: async (i: { phone: string; name: string; passcode: string; dailyCapUsd: number }) => {
      if (/^(\d)\1+$/.test(i.passcode)) throw new RegistrationFailed("bad_input", "That passcode is too easy to guess.");
      registered.push(i);
      return { userId: "u_1", telegramCode: "abc123" };
    },
  } as unknown as Accounts;
  return { accounts, registered };
}

function signupSetup(invited = ["+15550002222"], openSignup = false) {
  const a = fakeAccounts(invited);
  const placed: Array<{ number: string; toolUrl: string; keypad: unknown }> = [];
  const fetchFake = (async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    placed.push({ number: b.customer.number, toolUrl: b.assistant.model.tools[0].server.url, keypad: b.assistant.keypadInputPlan });
    return { ok: true, status: 201, json: async () => ({ id: "call-1" }) } as Response;
  }) as unknown as typeof fetch;
  const welcomed: string[] = [];
  const signup = createVapiSignup({ accounts: a.accounts, apiKey: "k", phoneNumberId: "pn", publicBaseUrl: "https://agent.example", fetch: fetchFake, callBackDelayMs: 0, openSignup, onRegistered: async (r) => void welcomed.push(r.phone) });
  const tool = (url: string, name: string, args: unknown) => {
    const u = new URL(url);
    return signup.handle(u.pathname, u.searchParams, { message: { type: "tool-calls", toolCallList: [{ id: "c1", function: { name, arguments: args } }] } });
  };
  const said = (r: { json?: unknown } | undefined) => (r!.json as { results: Array<{ result: string }> }).results[0].result;
  return { ...a, signup, placed, welcomed, tool, said };
}

describe("sign-up by phone", () => {
  it("offers nothing to a number without an invite", async () => {
    expect(await signupSetup().signup.offerFor("+19990000000")).toBeUndefined();
  });

  it("asks any unknown caller whether they are here to register when sign-up is open, and calls them back", async () => {
    const t = signupSetup([], true);
    const offer = (await t.signup.offerFor("+19990000000")) as { firstMessage: string; model: { tools: Array<{ server?: { url: string } }> } };
    expect(offer.firstMessage).toMatch(/Are you here to register/);
    expect(t.said(await t.tool(offer.model.tools[0].server!.url, "request_signup", {}))).toMatch(/call you back/);
    await new Promise((r) => setTimeout(r, 5));
    expect(t.placed.map((p) => p.number)).toEqual(["+19990000000"]);
    expect(t.registered).toEqual([]);
  });

  it("creates nothing on the inbound call, and calls the invited number back", async () => {
    const t = signupSetup();
    const offer = (await t.signup.offerFor("+15550002222")) as { model: { tools: Array<{ server?: { url: string } }> } };
    await t.tool(offer.model.tools[0].server!.url, "request_signup", {});
    await new Promise((r) => setTimeout(r, 5));
    expect(t.registered).toEqual([]);
    expect(t.placed.map((p) => p.number)).toEqual(["+15550002222"]);
    expect(t.placed[0].keypad).toMatchObject({ enabled: true });
  });

  it("creates the account on the call back when both keypad entries match", async () => {
    const t = signupSetup();
    await t.signup.callToSignUp("+15550002222");
    const url = t.placed[0].toolUrl;
    expect(t.said(await t.tool(url, "finish_signup", { name: "Ada", dailyCapUsd: 300, passcode: "482917", passcodeAgain: "482971" }))).toMatch(/did not match/);
    expect(t.registered).toEqual([]);
    expect(t.said(await t.tool(url, "finish_signup", { name: "Ada", dailyCapUsd: 300, passcode: "482917", passcodeAgain: "482917" }))).toMatch(/account is ready/);
    expect(t.registered).toEqual([{ phone: "+15550002222", name: "Ada", passcode: "482917", dailyCapUsd: 300 }]);
    expect(t.welcomed).toEqual(["+15550002222"]);
    // The token is spent, so a replay of the same request cannot make a second account.
    expect((await t.tool(url, "finish_signup", { name: "Eve", dailyCapUsd: 300, passcode: "482917", passcodeAgain: "482917" }))!.status).toBe(404);
  });

  it("says why when the passcode is refused, and lets them try again", async () => {
    const t = signupSetup();
    await t.signup.callToSignUp("+15550002222");
    expect(t.said(await t.tool(t.placed[0].toolUrl, "finish_signup", { name: "Ada", dailyCapUsd: 300, passcode: "111111", passcodeAgain: "111111" }))).toMatch(/too easy to guess/);
    expect(t.registered).toEqual([]);
  });
});

describe("texts in", () => {
  const TOKEN = "twilio-auth-token";
  const URL_ = "https://agent.example/api/sms/inbound";
  const sign = (form: Record<string, string>) =>
    createHmac("sha1", TOKEN).update(Object.keys(form).sort().reduce((acc, k) => acc + k + form[k], URL_), "utf8").digest("base64");
  function setup() {
    const sent: Array<[string, string]> = [];
    const signups: string[] = [];
    const heard: string[] = [];
    const sms = createSmsInbound({
      authToken: TOKEN,
      publicUrl: URL_,
      userForNumber: async (n) => (n === "+15550001111" ? "demo" : undefined),
      hasInvite: async (n) => n === "+15550002222",
      startSignup: async (n) => (signups.push(n), true),
      intercept: async (m) => (/^LOGIN\b/.test(m.text) ? { consumed: true, reply: "Filled." } : { consumed: false }),
      converse: async (_u, text) => (heard.push(text), `On it: ${text}`),
      send: async (to, text) => void sent.push([to, text]),
    });
    const text = async (from: string, body: string, sid = `SM${Math.random()}`, signature?: string) => {
      const form = { From: from, Body: body, MessageSid: sid };
      const r = await sms.handle(form, signature ?? sign(form));
      await new Promise((res) => setTimeout(res, 5));
      return r;
    };
    return { sent, signups, heard, text };
  }

  it("refuses a request that Twilio did not sign", async () => {
    const t = setup();
    expect((await t.text("+15550001111", "pay my rent", "SM1", "forged")).status).toBe(403);
    expect(t.heard).toEqual([]);
  });

  it("passes a registered user's text to the talking model and replies by text", async () => {
    const t = setup();
    await t.text("+15550001111", "pay my rent");
    expect(t.sent).toEqual([["+15550001111", "On it: pay my rent"]]);
  });

  it("handles a message once even when Twilio sends it twice", async () => {
    const t = setup();
    await t.text("+15550001111", "pay my rent", "SM-same");
    await t.text("+15550001111", "pay my rent", "SM-same");
    expect(t.heard).toEqual(["pay my rent"]);
  });

  it("starts the sign-up call for an invited number and gives everyone else one generic reply", async () => {
    const t = setup();
    await t.text("+15550002222", "JOIN");
    await t.text("+19990000000", "hello");
    expect(t.signups).toEqual(["+15550002222"]);
    expect(t.sent.map(([, x]) => x)).toEqual([expect.stringMatching(/calling you now/), "This number is not set up for this agent."]);
  });

  it("takes a LOGIN reply the agent asked for, before the model and before the secret filter", async () => {
    const t = setup();
    await t.text("+15550001111", "LOGIN K7Q2\nuser: kai\npass: hunter2");
    expect(t.heard).toEqual([]);
    expect(t.sent).toEqual([["+15550001111", "Filled."]]);
  });

  it("does not pass a texted passcode to the model", async () => {
    const t = setup();
    await t.text("+15550001111", "my passcode is 482917");
    expect(t.heard).toEqual([]);
    expect(t.sent[0][1]).toMatch(/do not text passcodes/);
  });
});
