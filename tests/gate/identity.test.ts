import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRootDomain } from "notte-sdk";
import { MemoryStore } from "@/contracts/fakes";
import { siteUrlsFrom } from "@/lib/agent/doer/login";
import { buildDoerTools, type DoerCtx } from "@/lib/agent/doer/tools";
import { loadIdentity, PLACEHOLDER, userVault } from "@/lib/notte-identity";
import { credentialBroker, emptyMask, setCredentialChannel } from "@/lib/trust/credentials";
import { fakePage, PAGE_PASS, PAGE_USER } from "./fake-page";

type Creds = { username?: string; email?: string; password: string };
let page: ReturnType<typeof fakePage>;
let stored: Map<string, Creds>;
let getCredentialsCalls: number;
let swap = true;

/** Notte as the doer sees it: sessions on the fake page, where a fill with a placeholder gets the vault's real value inside the "browser". */
const fakeNotte = () => ({
  sessions: {
    ...page.sessions,
    async execute(id: string, a: { type: string; selector?: string; value?: string }) {
      const c = swap ? stored.get("bayrent.example") : undefined;
      if (a.type === "fill" && c && a.value === PLACEHOLDER.password) return page.sessions.execute(id, { ...a, value: c.password });
      if (a.type === "fill" && c && (a.value === PLACEHOLDER.username || a.value === PLACEHOLDER.email)) return page.sessions.execute(id, { ...a, value: c.username ?? c.email });
      return page.sessions.execute(id, a);
    },
  },
  Persona: () => ({
    get: async () => ({ email: "pat@mail.test", phone_number: null }),
    emails: async () => [{ subject: "Your code", sender_email: "no-reply@site.test", text_content: "Code 123456", created_at: "2026-12-13T10:00:00Z" }, { subject: "old", sender_email: null, text_content: null, created_at: "2026-12-12T10:00:00Z" }],
    sms: async () => [],
  }),
  Vault: () => ({
    hasCredential: async (url: string) => stored.has(getRootDomain(url)),
    listCredentials: async () => [...stored].map(([url, c]) => ({ url, username: c.username ?? null, email: c.email ?? null })),
    addCredentials: async (url: string, c: Creds) => { stored.set(getRootDomain(url), c); },
    getCredentials: async () => { getCredentialsCalls++; throw new Error("the password must not be fetched"); },
  }),
});
vi.mock("@/lib/notte", () => ({ notte: () => fakeNotte(), stopSession: async () => {} }));

const flush = () => new Promise((r) => setTimeout(r, 5));
const JSON_PASS = "from-vault-json-9";
const VAULT_PASS = "from-notte-vault-7";

function setup(opts: { withVault?: boolean; sites?: boolean } = {}) {
  const store = new MemoryStore();
  const mask = emptyMask();
  mask.selectors = () => credentialBroker().maskSelectors("r1");
  const ctx: DoerCtx = {
    req: { runId: "r1", userId: "kai", instruction: "x", workspaceDir: "/nope", mode: "live" },
    sessionId: "s1", store, elements: new Map(), mask,
    vault: { sites: opts.sites ? { bayrent: { url: "https://bayrent.example/", username: "json-user", password: JSON_PASS } } : {} },
    siteUrls: { bayrent: "https://bayrent.example/" },
    ...(opts.withVault === false ? {} : { userVault: userVault("v1") }),
  };
  const tools = buildDoerTools(ctx, async () => { throw new Error("no gate"); });
  const call = (name: "login" | "needs_credentials", input: object) =>
    (tools[name].execute as (i: object, o: object) => Promise<unknown>)(input, { toolCallId: "t", messages: [] });
  return { store, ctx, call };
}

/** A chat user who answers the next LOGIN request with the given user and password. */
function userAnswers(user: string, pass: string) {
  setCredentialChannel({
    send: async (userId, text) => {
      const code = /LOGIN (\S{4})/.exec(text)![1];
      setTimeout(() => credentialBroker().intercept({ userId, text: `LOGIN ${code}\nuser: ${user}\npass: ${pass}` }), 0);
    },
  });
}

const everything = (s: ReturnType<typeof setup>, out: unknown) => JSON.stringify([s.store.steps, out]);

beforeEach(() => { page = fakePage({ accept: (u, p) => (u === "vault-user" && p === VAULT_PASS) || (u === PAGE_USER && p === PAGE_PASS) }); stored = new Map(); getCredentialsCalls = 0; swap = true; setCredentialChannel(undefined); });
afterEach(() => setCredentialChannel(undefined));

describe("login", () => {
  it("signs in from the user's Notte vault when it has the site, without fetching the password", async () => {
    stored.set("bayrent.example", { username: "vault-user", password: VAULT_PASS });
    const s = setup({ sites: true });
    const out = (await s.call("login", { site: "bayrent" })) as { success: boolean; via?: string };
    expect(out).toMatchObject({ success: true, via: "vault" });
    expect(page.state.signedInAs).toBe("vault-user"); // not json-user: the vault came first
    expect(getCredentialsCalls).toBe(0);
    for (const secret of [VAULT_PASS, JSON_PASS, "json-user", PLACEHOLDER.password]) expect(everything(s, out)).not.toContain(secret);
  });

  it("finds the site by its SITES.md name when there is no vault.json", async () => {
    stored.set("bayrent.example", { username: "vault-user", password: VAULT_PASS });
    const out = await setup().call("login", { site: "bayrent" });
    expect(out).toMatchObject({ success: true, via: "vault" });
  });

  it("reads site names and urls from a SITES.md table", () => {
    expect(siteUrlsFrom("| Site | What | Website |\n|---|---|---|\n| ParaBank | Demo bank | https://parabank.parasoft.com/parabank/index.htm |")).toEqual({ parabank: "https://parabank.parasoft.com/parabank/index.htm" });
  });

  it("falls back to vault.json when the user's vault lacks the site", async () => {
    page = fakePage({ accept: (u, p) => u === "json-user" && p === JSON_PASS });
    const s = setup({ sites: true });
    const out = (await s.call("login", { site: "bayrent" })) as { success: boolean; via?: string };
    expect(out.success).toBe(true);
    expect(out.via).toBeUndefined();
    expect(page.state.signedInAs).toBe("json-user");
    expect(everything(s, out)).not.toContain(JSON_PASS);
  });

  it("points the model at needs_credentials when neither has the site", async () => {
    const s = setup();
    const out = (await s.call("login", { site: "bayrent" })) as { success: boolean; message: string };
    expect(out.success).toBe(false);
    expect(out.message).toContain("needs_credentials");
  });

  it("does not submit when Notte left the placeholder in the password field", async () => {
    stored.set("bayrent.example", { username: "vault-user", password: VAULT_PASS });
    swap = false;
    const s = setup();
    const out = (await s.call("login", { site: "bayrent.example" })) as { success: boolean; message: string };
    expect(out.success).toBe(false);
    expect(out.message).toContain("needs_credentials");
    expect(page.state.submits).toBe(0);
  });
});

describe("needs_credentials saves into the user's vault", () => {
  const FIELDS = { userField: "#u", passField: "#p", submit: "#go" };

  it("saves the login after a fill that signed in, and no value reaches a step or output", async () => {
    const s = setup();
    userAnswers(PAGE_USER, PAGE_PASS);
    const out = await s.call("needs_credentials", FIELDS);
    expect(out).toMatchObject({ credentials_filled: true });
    await flush();
    expect([...stored.keys()]).toEqual(["bayrent.example"]);
    expect(stored.get("bayrent.example")).toMatchObject({ password: PAGE_PASS });
    expect(s.store.steps.some((x) => x.tool === "vault_save" && (x.output as { saved: boolean }).saved)).toBe(true);
    for (const secret of [PAGE_PASS, PAGE_USER]) expect(everything(s, out)).not.toContain(secret);
  });

  it("does not save a login the site rejected", async () => {
    const s = setup();
    userAnswers("alice", "wrong-password");
    await s.call("needs_credentials", FIELDS);
    await flush();
    expect(stored.size).toBe(0);
  });

  it("the next run signs in from the vault without asking", async () => {
    userAnswers(PAGE_USER, PAGE_PASS);
    await setup().call("needs_credentials", FIELDS);
    await flush();
    page = fakePage({ accept: (u, p) => u === PAGE_USER && p === PAGE_PASS });
    setCredentialChannel(undefined); // no chat: it must not ask
    const s = setup();
    const out = await s.call("login", { site: "bayrent.example" });
    expect(out).toMatchObject({ success: true, via: "vault" });
    expect(everything(s, out)).not.toContain(PAGE_PASS);
  });
});

describe("persona_inbox", () => {
  it("is offered only when the user has a persona, and returns the address and mail newer than since", async () => {
    const without = buildDoerTools(setup().ctx, async () => { throw new Error("x"); });
    expect("persona_inbox" in without).toBe(false);
    const s = setup();
    s.ctx.personaId = "p1";
    const tools = buildDoerTools(s.ctx, async () => { throw new Error("x"); });
    const out = (await (tools.persona_inbox!.execute as (i: object, o: object) => Promise<unknown>)({ since: "2026-12-13T00:00:00Z" }, { toolCallId: "t", messages: [] })) as { address: string; emails: { subject: string }[] };
    expect(out.address).toBe("pat@mail.test");
    expect(out.emails.map((e) => e.subject)).toEqual(["Your code"]);
  });
});

describe("loadIdentity", () => {
  const saved = process.env.SMOL_DATABASE_URL_AGENT;
  afterEach(() => { if (saved === undefined) delete process.env.SMOL_DATABASE_URL_AGENT; else process.env.SMOL_DATABASE_URL_AGENT = saved; });

  it("is empty when no database is configured", async () => {
    delete process.env.SMOL_DATABASE_URL_AGENT;
    expect(await loadIdentity("kai")).toEqual({});
  });

  it("is empty when the database is unreachable", async () => {
    process.env.SMOL_DATABASE_URL_AGENT = "postgres://u:p@127.0.0.1:1/none";
    expect(await loadIdentity("kai")).toEqual({});
  });
});
