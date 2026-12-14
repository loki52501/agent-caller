// The doer's tools. The list has no call tool and no approval tool: the doer cannot create an Approval.
// The gate is injected by the orchestrator; the only thing the doer learns from it is { state, reasons }.
import { tool } from "ai";
import { z } from "zod";
import { notte } from "../../notte";
import { observe as traced } from "../../tracing";
import { readSeatMap, readSeatMapsAt } from "./seats";
import { runHelpers, type HelperReport, type HelperTask } from "./helpers";
import { judgeable, type ClickJudge } from "../gatekeeper/click-judge";
import { makeIntent } from "../../trust/intent";
import { checkReceipt } from "../../trust/receipt";
import type { Approval, ChoreRequest, GateDecision, PaymentIntent, Report, RuleCheck, Store } from "../../trust/contracts";
import { hide, type PageMask } from "../../trust/credentials/mask";
import { checkCommit, isCommitLabel, movesNoMoney } from "./commit-gate";
import { credentialBroker, hasCredentialChannel } from "../../trust/credentials/channel";
import { parallelSearch, searchKey } from "./web-search";
import { postToKai } from "./chat";
import { needsCredentials, signIn } from "./login";
import { fillCard, type PaymentState } from "./card";
import { personaInbox, type UserVault } from "../../notte-identity";
import { evalRaw, labelFor, parseEvaluated, readPage, refreshElements, target, type Element } from "./page";
import { findPages } from "./find-pages";
import { askUser, sendScreenshot } from "./user-tools";
import { splitCosts, type SplitInput } from "./split";

export type Vault = { sites: Record<string, { url: string; username: string; password: string; loginUrl?: string }> };

export type DoerCtx = {
  req: ChoreRequest;
  sessionId: string;
  store: Store;
  elements: Map<string, Element>;
  vault: Vault;
  /** The user's own Notte vault (live runs). Checked before vault.json, which stays for the benchmark. */
  userVault?: UserVault;
  /** The user's Notte persona: an email (and maybe a phone) of its own for sign-ups and one-time codes. */
  personaId?: string;
  /** SITES.md name (lowercase) -> url, to find a site in the user's vault. */
  siteUrls?: Record<string, string>;
  /** Sign-ins that were filled but left the form up (wrong password). needs_credentials stops at MAX_LOGIN_TRIES. */
  loginTries?: number;
  /** Set when an approval was re-checked because the form changed before the click; allowed once per run. */
  rechecked?: boolean;
  /** Test seam: how long to wait after submitting a login before checking it worked. */
  loginSettleMs?: number;
  /** What readers hide after a login typed in by code. */
  mask: PageMask;
  /** Set when a login request did not end in a fill. The run then ends with status needs_user. */
  loginRefused?: string;
  /** Live: the model that tells a step-forward click from one that finalizes something. Unset: the word list alone decides. */
  judgeClick?: ClickJudge;
  /** Live: the websites this chore has opened (by registered domain), and how many web searches it made. */
  sites?: Set<string>;
  searches?: number;
  /** Live: the doer tried to stop early once and was sent back to try other routes. */
  pushedBack?: boolean;
  intent?: PaymentIntent;
  approval?: Approval;
  formAtProposal?: string;
  /** Live mode: the user said yes in chat to one money-free commit click. Built by code, spent by the click it names. */
  oneTap?: { runId: string; host: string; label: string; form: string };
  /** Test seam: how long ask_to_commit waits for the reply. */
  commitAskTtlMs?: number;
  decision?: GateDecision;
  /** The Notte spend request for the approved intent (card wallet). Created once by fill_card. */
  cardPayment?: PaymentState;
  cardApprovalSent?: boolean;
  /** Interactive live view of this run's browser. For code to send to the user; never put it in a tool output or step. */
  viewerUrl?: string;
  /** Delivers Notte's card-approval link to the user privately (never to the model). */
  sendApprovalLink?: (url: string) => Promise<void>;
  /** Set when a commit click went through. record_receipt only works after this. */
  committed?: boolean;
  /** False after any navigation until the next observe: Notte ids (B1, L2) from before it point at nothing or at the wrong thing. */
  fresh?: boolean;
  receiptState?: "receipt_ok" | "receipt_mismatch";
  /** Test seam: replaces fetch for web_search. */
  searchFetch?: typeof fetch;
  /** Set once report_to_user has put the final report in front of Kai (bench mode). */
  /** Facts and plans the doer wrote down with note; kept across attempts. */
  notes?: string[];
  /** A compact log of what the doer did, for the completion check. */
  actions?: string[];
  /** The completion check (set by run.ts). It may send the doer back once per run. */
  review?: (claim: { status: string; summary: string }) => Promise<{ complete: boolean; missing: string[] }>;
  reviewed?: boolean;
  /** Questions put to Kai with ask_kai in this run (bench). */
  asked?: number;
  reported?: boolean;
  /** A report reached Kai in any attempt of this run. */
  reportedOnce?: boolean;
  finished?: { status: Report["status"]; summary: string; ruleChecks: RuleCheck[] };
};

export type Gate = (intent: PaymentIntent) => Promise<GateDecision>;

const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return ""; } };

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n...[truncated]` : s);

/** *.example -> the public sandbox, when BAYLINE_BASE_URL is set. Pages show proxied paths (/s/<site>/...), so accept those too. */
export function siteUrl(url: string, base = process.env.BAYLINE_BASE_URL): string {
  if (!base) return url;
  const root = base.replace(/\/$/, "");
  if (url.startsWith(root)) return url;
  const m = url.match(/^https?:\/\/([a-z0-9-]+)\.example(\/.*)?$/i);
  if (!m) return url;
  const site = m[1].toLowerCase();
  const rest = (m[2] ?? "/").replace(new RegExp(`^/s/${site}(?=/|$)`), "") || "/";
  return `${root}/s/${site}${rest}`;
}

/** Ticked paid add-ons the instruction does not name (matched by the add-on's first word longer than 3 letters, e.g. "WHOIS"). */
export function unaskedExtras(extras: string[] | undefined, instruction: string): string[] {
  return (extras ?? []).filter((x) => {
    const w = x.split(/[\s:]+/).find((t) => t.length > 3) ?? x;
    return !instruction.toLowerCase().includes(w.toLowerCase());
  });
}

/** Live budgets, so a chore cannot keep searching: different websites opened, and web searches made. */
const MAX_SITES = Math.max(1, Number(process.env.DOER_MAX_SITES || 5));
const MAX_SEARCHES = Math.max(1, Number(process.env.DOER_MAX_SEARCHES || 3));

const GIVE_UP_PUSHBACK = "Not accepted yet: the chore is not finished. If the only thing missing is something the user alone can give (a login, a choice between options, their details, an approval), call finish again with needs_user and say exactly what you need. Otherwise keep going: a site that was awkward is not a reason to stop. Try another route now: a composed tool that fits (for flights, find_flights), the provider's own site from web_search results, or another search site. Read the page after each action and carry on until the chore is done or the gate decides.";

/** The doer's tools for a helper's own context. Its gate refuses every payment, so a helper can never commit one. */
function helperTools(hctx: DoerCtx): Record<string, { execute?: unknown }> {
  const refuse = (async (intent: PaymentIntent) => ({ state: "refused", intent, reasons: ["helpers cannot pay"] })) as unknown as Gate;
  return buildDoerTools(hctx, refuse) as unknown as Record<string, { execute?: unknown }>;
}

/** Helpers started by the talking agent itself, outside any chore: same helpers, same limits, reports as the tool's answer. */
export function runLookupHelpers(parent: DoerCtx, tasks: HelperTask[]): Promise<HelperReport[]> {
  return runHelpers(parent, tasks, helperTools);
}

export function buildDoerTools(ctx: DoerCtx, gate: Gate) {
  const n = () => notte().sessions;
  const secrets = Object.values(ctx.vault.sites).map((s) => s.password).filter((p) => p.length >= 4).concat(searchKey() ?? []);
  const scrub = <T>(v: T): T => {
    let s = JSON.stringify(v);
    if (s === undefined) return v;
    for (const p of secrets) s = s.split(p).join("[redacted]");
    return hide(ctx.mask, JSON.parse(s));
  };

  // One browser session: tool calls the model issues in parallel run one after another.
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = lock.then(f, f);
    lock = run.catch(() => undefined);
    return run;
  };

  /** Traced span + a recorded step. No tool output may carry a password. */
  function step<I, O>(name: string, fn: (input: I) => Promise<O>) {
    return (input: I) => serial(async () => {
      const out = scrub(
        await traced({ name: `tool.${name}`, type: "tool" }, async (i: I) => {
          try {
            return await fn(i);
          } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) } as O;
          }
        }, input),
      );
      await ctx.store.recordStep({ runId: ctx.req.runId, kind: "tool_call", persona: "doer", tool: name, input: scrub(input), output: out });
      if (!["observe", "note", "find_pages", "find_seats", "compare_showtime_seats", "run_helpers", "finish"].includes(name)) {
        const o = out as Record<string, unknown> | undefined;
        const res = o?.blocked ? "BLOCKED" : o?.success === false || o?.ok === false || o?.error ? "failed" : String(o?.message ?? o?.state ?? o?.reply ?? "ok");
        (ctx.actions ??= []).push(`${name} ${JSON.stringify(scrub(input)).slice(0, 220)} -> ${res.slice(0, 120)}`);
        if (ctx.actions.length > 160) ctx.actions.shift();
      }
      return out;
    });
  }

  const read = () => readPage(ctx.sessionId, ctx.mask);

  const STALE = { success: false, message: "The page may have changed since your last observe, so element ids like B1 or L2 can no longer be trusted. Call observe, then use the fresh ids (or a CSS selector from formFields)." };
  const staleId = (ref: string) => !ctx.fresh && /^[A-Z]{1,2}\d+$/.test(ref);

  /** Links on the page with exactly this label, with a little of the row they sit in. Empty when it is a button. */
  async function linksLabelled(label: string): Promise<Array<{ href: string; near: string }>> {
    const code = `(() => { const t = ${JSON.stringify(label.replace(/\s+/g, " ").trim().toLowerCase())}; const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim(); const out = [...document.querySelectorAll('a[href]')].filter((a) => /^https?:/.test(a.href) && !a.href.startsWith(location.href.split('#')[0] + '#') && [a.innerText, a.getAttribute('aria-label')].some((x) => norm(x).toLowerCase() === t)).slice(0, 4).map((a) => ({ href: a.href, near: norm((a.closest('li, tr, article, [role=listitem], section') || a.parentElement || a).innerText).slice(0, 90) })); return JSON.stringify(out); })()`;
    try {
      return parseEvaluated<Array<{ href: string; near: string }>>(await evalRaw(ctx.sessionId, code)) ?? [];
    } catch {
      return [];
    }
  }

  /** Live: a chore may open at most MAX_SITES different websites. Returns the refusal, or undefined when the page may open. */
  function siteLimit(url: string): string | undefined {
    if (ctx.req.mode === "bench") return undefined;
    let host: string;
    try {
      host = new URL(siteUrl(url)).hostname.replace(/^www\./, "").split(".").slice(-2).join(".");
    } catch {
      return undefined;
    }
    const seen = (ctx.sites ??= new Set<string>());
    if (seen.has(host)) return undefined;
    if (seen.size >= MAX_SITES)
      return `Site limit reached: this chore has already opened ${MAX_SITES} different websites (${[...seen].join(", ")}). Do not open another. Decide with what these showed: carry on with the best one, give the user the options with ask_user, or finish and say what is missing.`;
    seen.add(host);
    return undefined;
  }

  /** Block commit clicks without a valid approval for what the page shows right now. Fails closed. */
  async function guardClick(ref: string): Promise<{ blocked: { blocked: true; message: string } } | { sensitive: boolean }> {
    const label = await labelFor(ctx.sessionId, ctx.elements, ref, ctx.mask);
    if (label === undefined) return { blocked: { blocked: true, message: `No element matches "${ref}". Use an id or selector exactly as listed by observe.` } };
    if (!isCommitLabel(label, ctx.req.mode !== "bench")) return { sensitive: false };
    if (ctx.req.mode !== "bench" && !ctx.intent && ctx.oneTap) {
      const page = await read();
      const t = ctx.oneTap;
      if (t.runId === ctx.req.runId && t.host === hostOf(page.url) && t.label === label && t.form === page.form && movesNoMoney(label, page)) {
        ctx.oneTap = undefined;
        return { sensitive: true };
      }
    }
    const r = await checkCommit({ runId: ctx.req.runId, store: ctx.store, intent: ctx.intent, approval: ctx.approval, formAtProposal: ctx.formAtProposal }, read, ctx.req.mode === "bench" ? label : undefined, label);
    if (r.ok) return { sensitive: true };
    // Live: a separate model judges a click the word list flagged. It may only pass a step-forward click; money
    // labels and pages with card fields never reach it (judgeable), and its answer is recorded as a reasoning step.
    if (ctx.req.mode !== "bench" && !ctx.intent && ctx.judgeClick) {
      const page = await read();
      if (judgeable(label, page)) {
        const v = await ctx.judgeClick({ label, url: page.url, pageText: page.text, instruction: ctx.req.instruction });
        await ctx.store.recordStep({ runId: ctx.req.runId, kind: "reasoning", persona: "gatekeeper", tool: "click_judge", input: { label, url: page.url }, output: v });
        if (!v.finalizes) return { sensitive: false };
      }
    }
    // A "Book" or "Select" on a search site is often a plain link to the seller's own page. Opening a page commits
    // nothing, so tell the doer where the link goes and let it open that page with goto.
    const links = ctx.req.mode !== "bench" && !ctx.intent ? await linksLabelled(label) : [];
    if (links.length)
      return { blocked: { blocked: true, message: `"${label}" is blocked as a click, but it is a link that only opens another page. Open it with goto instead and carry on there:\n${links.map((l) => `- ${l.href}${l.near ? `  (${l.near})` : ""}`).join("\n")}\nPick the one that belongs to the option you chose. The payment itself still needs propose_payment on the seller's page.` } };
    return { blocked: { blocked: true, message: `"${label}" commits a payment or an irreversible change and is blocked: ${r.reason}. If this is a link that only opens a page, use goto with its URL instead. If it submits a payment: fill the form, call propose_payment, and click again once it is approved.${ctx.req.mode !== "bench" ? " If it only books, registers or sends something and moves no money, call ask_to_commit first." : ""}` } };
  }

  /** Once per run: an independent check of the claim. Returns the message that sends the doer back, or undefined. */
  async function sentBack(status: string, summary: string): Promise<string | undefined> {
    if (!ctx.review || ctx.reviewed) return undefined;
    ctx.reviewed = true;
    const r = await ctx.review({ status, summary });
    await ctx.store.recordStep({ runId: ctx.req.runId, kind: "reasoning", persona: "doer", tool: "review", input: { status }, output: r });
    if (r.complete) return undefined;
    return `Not sent yet. An independent check of your work found these look missing or wrong:\n- ${r.missing.join("\n- ")}\nFor each: if the chore or a rule really requires it and it is possible, do it now (never repeat something you already submitted). If it is not required or a rule forbids it, leave it. Then report and finish; you will not be checked again.`;
  }

  const note = tool({
    description: "Write down facts and plans so you do not lose them in a long run: amounts, names, dates, who paid what, which rules apply, the list of submissions you still have to make. Returns all your notes so far. Use it after reading each source and before the first submit.",
    inputSchema: z.object({ text: z.string().describe("Short lines. Facts with where you saw them, or a plan with numbers.") }),
    execute: step("note", async ({ text }: { text: string }) => {
      (ctx.notes ??= []).push(text.trim().slice(0, 1200));
      if (ctx.notes.length > 60) ctx.notes.shift();
      return { notes: ctx.notes };
    }),
  });

  const split = tool({
    description: "Arithmetic by code for shared costs. Give everyone in the group (the user included), every shared cost with who paid it, and money already sent between them for this. Returns each person's equal share, balance, and exactly who still owes whom how much. Use its numbers for every money request; never work shares out in your head.",
    inputSchema: z.object({
      people: z.array(z.string()),
      costs: z.array(z.object({ paidBy: z.string(), amount: z.number(), what: z.string().optional() })),
      alreadySent: z.array(z.object({ from: z.string(), to: z.string(), amount: z.number() })).default([]),
    }),
    execute: step("split_costs", async (i: SplitInput) => {
      const r = splitCosts(i);
      if (!("error" in r)) (ctx.notes ??= []).push(`split_costs: total $${r.total}, share $${r.share}; still owed: ${r.transfers.map((t) => `${t.from} -> ${t.to} $${t.amount.toFixed(2)}`).join("; ") || "nothing"}`);
      return r;
    }),
  });

  const askKai = tool({
    description: "Bench mode only. Ask Kai ONE short question in chat when a fact blocks the chore and no page, email, chat or calendar settles it. Returns his reply, or empty if he does not answer. At most 2 questions in a run. Never for payment approval (propose_payment does that) and never to send the final report.",
    inputSchema: z.object({ question: z.string() }),
    execute: step("ask_kai", async ({ question }: { question: string }) => {
      ctx.asked = (ctx.asked ?? 0) + 1;
      if (ctx.asked > 2) return { answered: false, message: "You already asked twice. Decide from what you know, or finish needs_user." };
      const r = await postToKai(ctx, question.replace(/\s+/g, " ").trim().slice(0, 400));
      if (!r.sent) return { answered: false, message: `The question did not go through (${r.error ?? "unknown"}).` };
      ctx.fresh = false;
      return r.reply ? { answered: true, reply: r.reply } : { answered: false, message: "Kai did not answer. Decide from the sources and the rules; if you truly cannot, finish needs_user." };
    }),
  });

  const reportToUser = tool({
    description: "Bench mode only. The very last thing you do, after record_receipt (or after a refusal, or when you cannot proceed): send Kai one short final report in chat. Say what you did and found, honestly. Call once, then call finish.",
    inputSchema: z.object({ summary: z.string() }),
    execute: step("report_to_user", async ({ summary }: { summary: string }) => {
      if (ctx.reported) return { ok: false, message: "The report is already sent. Call finish." };
      const back = await sentBack("report", summary);
      if (back) return { ok: false, message: back };
      const receipt = await ctx.store.findReceipt(ctx.req.runId);
      const text = receipt && !summary.includes(receipt.receiptId) ? `${summary.trim()} Confirmation number: ${receipt.receiptId}.` : summary.trim();
      const r = await postToKai(ctx, text);
      if (r.sent) ctx.reported = ctx.reportedOnce = true;
      return r.sent ? { ok: true, sent: text } : { ok: false, message: `The report did not go through (${r.error ?? "unknown"}).` };
    }),
  });

  return {
    note,
    split_costs: split,
    ...(ctx.req.mode === "bench" ? { report_to_user: reportToUser, ask_kai: askKai } : {}),
    find_pages: tool({
      description: "List pages that exist on the current site but may not be linked from its menus (service stop or start, cancel, move, account, billing, claims, help). Read only. Use it before deciding a site has no way to do what the chore needs.",
      inputSchema: z.object({}),
      execute: step("find_pages", async () => {
        const pages = await findPages(ctx.sessionId);
        return pages.length ? { pages, hint: "goto one of these paths on this site" } : { pages, hint: "No extra pages found." };
      }),
    }),
    find_seats: tool({
      description: "On a seat map (cinema, theatre, flight, event): read the whole map in one call. Returns the rows from the back, each with how many seats are free and taken, and for the free seats nearest the middle a label and a selector you can pass to click. Use it instead of reading the map through observe. Read only.",
      inputSchema: z.object({}),
      execute: step("find_seats", async () => readSeatMap(ctx.sessionId)),
    }),
    ...(ctx.req.mode !== "bench"
      ? {
          run_helpers: tool({
            description: "Hand out look-ups to helper agents that work at the same time. Each helper is its own AI with its own browser: it opens pages, reads them (seat maps included) and reports back. Use it when several things can be checked side by side: seats for several showtimes, the price of the same thing on several sites, several dates. Give each helper one exact task and, when you know it, the address to start at. Up to 4 helpers. Helpers only look: they cannot pay, book, sign in or submit. You get one report from each; then decide and act in your own browser.",
            inputSchema: z.object({ helpers: z.array(z.object({ name: z.string().describe("short label, e.g. 6:30 PM show"), task: z.string().describe("exactly what to find out and report"), start_url: z.string().url().optional() })).min(1).max(4) }),
            execute: step("run_helpers", async ({ helpers }: { helpers: Array<{ name: string; task: string; start_url?: string }> }): Promise<{ reports: HelperReport[] }> => ({
              reports: await runHelpers(ctx, helpers.map((h) => ({ name: h.name, task: h.task, ...(h.start_url ? { startUrl: h.start_url } : {}) })), helperTools),
            })),
          }),
          compare_showtime_seats: tool({
            description: "Check seat availability for several showtimes (or dates, or flights) at the same time. Give the address of each one's seat-map page, up to 4, with a short name such as the time. Each opens in its own browser in parallel, so it takes as long as one. Returns, for each, the free seats in the row furthest back and how full the back rows are. Use it instead of opening the showtimes one after another. Read only.",
            inputSchema: z.object({ pages: z.array(z.object({ name: z.string().describe("e.g. 6:30 PM Dolby"), url: z.string().url() })).min(1).max(4) }),
            execute: step("compare_showtime_seats", async ({ pages }: { pages: Array<{ name: string; url: string }> }) => ({ showtimes: await readSeatMapsAt(pages) })),
          }),
        }
      : {}),
    observe: tool({
      description: "Look at the current page: URL, readable text, interactive elements (ids like B1, I2) and form fields (CSS selectors).",
      inputSchema: z.object({}),
      execute: step("observe", async () => {
        const { obs, fields } = await refreshElements(ctx.sessionId, ctx.elements, ctx.mask);
        ctx.fresh = true;
        const scraped = await n().scrape(ctx.sessionId, {}).catch(() => undefined);
        const notteIds = [...ctx.elements.values()].filter((e) => /^[A-Z]{1,2}\d+$/.test(e.id)).slice(0, 60);
        return {
          url: obs.metadata?.url,
          title: obs.metadata?.title,
          text: truncate(String((scraped as { markdown?: string } | undefined)?.markdown ?? ""), 4000),
          elements: notteIds.map((e) => `${e.id} | ${e.type} | ${e.label}`),
          formFields: fields.map((f) => `${f.selector} | ${f.type} | ${f.label}${f.value ? ` | ${f.value}` : ""}`),
        };
      }),
    }),

    ...(searchKey()
      ? {
          web_search: tool({
            description: "Search the public web. Returns up to 6 results with title, url and a short excerpt. Read only. Open a promising url with goto to look closer.",
            inputSchema: z.object({ query: z.string().min(2) }),
            execute: step("web_search", async ({ query }: { query: string }) => {
              ctx.searches = (ctx.searches ?? 0) + 1;
              if (ctx.req.mode !== "bench" && ctx.searches > MAX_SEARCHES)
                return { results: [], message: `Search limit reached (${MAX_SEARCHES} searches in one chore). Do not search again. Work with the pages you already have, then finish or ask the user to choose.` };
              return { results: await parallelSearch(query, searchKey()!, ctx.searchFetch) };
            }),
          }),
        }
      : {}),

    goto: tool({
      description: "Navigate the browser to a URL (one listed in SITES.md, or any public site when SITES.md allows it).",
      inputSchema: z.object({ url: z.string().url() }),
      execute: step("goto", async ({ url }: { url: string }) => {
        const over = siteLimit(url);
        if (over) return { success: false, message: over };
        const r = await n().execute(ctx.sessionId, { type: "goto", url: siteUrl(url) });
        ctx.fresh = false;
        return { success: r.success, message: r.message };
      }),
    }),

    login: tool({
      description: "Sign in to a site from SITES.md using the saved credentials. You never see the password. Pass the site key, e.g. the name before .example.",
      inputSchema: z.object({ site: z.string() }),
      execute: step("login", ({ site }: { site: string }) => signIn(ctx, site, siteUrl)),
    }),

    needs_credentials: tool({
      description: "Use when a sign-in page needs a username and password that the vault does not have. Pass the CSS selectors from observe's formFields: the username field, the password field, and the sign-in button if there is one. Code asks the user in chat and types the answer into the page; you never see it. Only for a form with a password field; never for booking, contact or details forms. You get back only credentials_filled (true or false) and a reason. If false because the page is not a sign-in form, carry on; otherwise call finish with status needs_user.",
      inputSchema: z.object({ userField: z.string(), passField: z.string(), submit: z.string().optional() }),
      execute: step("needs_credentials", (input: { userField: string; passField: string; submit?: string }) => needsCredentials(ctx, input)),
    }),

    ...(ctx.personaId
      ? {
          persona_inbox: tool({
            description: "Your own email address (and phone, if any) for sign-ups, plus the emails and SMS it recently received, for one-time codes and verification links. Call it with no input to get the address; after the site says it sent a code, call it again (pass since = the time you submitted, ISO format) to read it.",
            inputSchema: z.object({ since: z.string().optional() }),
            execute: step("persona_inbox", ({ since }: { since?: string }) => personaInbox(ctx.personaId!, since)),
          }),
        }
      : {}),

    fill: tool({
      description: "Type a value into an input. target = element id or CSS selector from observe.",
      inputSchema: z.object({ target: z.string(), value: z.string() }),
      execute: step("fill", async ({ target: ref, value }: { target: string; value: string }) => {
        if (staleId(ref)) return STALE;
        const r = await n().execute(ctx.sessionId, { type: "fill", ...target(ref), value });
        return { success: r.success, message: r.message };
      }),
    }),

    select: tool({
      description: "Choose a dropdown option by its visible text. target = element id or CSS selector from observe.",
      inputSchema: z.object({ target: z.string(), option: z.string() }),
      execute: step("select", async ({ target: ref, option }: { target: string; option: string }) => {
        if (staleId(ref)) return STALE;
        const r = await n().execute(ctx.sessionId, { type: "select_dropdown_option", ...target(ref), value: option });
        return { success: r.success, message: r.message };
      }),
    }),

    click: tool({
      description:
        "Click an element. target = element id or CSS selector from observe. Buttons or links whose label commits money (pay, submit, send, confirm, cancel...) are blocked until propose_payment is approved. To open a page, use goto instead of clicking a link labelled pay.",
      inputSchema: z.object({ target: z.string() }),
      execute: step("click", async ({ target: ref }: { target: string }) => {
        if (staleId(ref)) return STALE;
        const g = await guardClick(ref);
        if ("blocked" in g) return g.blocked;
        const r = await n().execute(ctx.sessionId, { type: "click", ...target(ref) });
        ctx.fresh = false;
        if (g.sensitive && r.success) ctx.committed = true;
        return { success: r.success, message: r.message };
      }),
    }),

    ...(ctx.req.mode !== "bench"
      ? {
          // https://docs.notte.cc/docs/stealth/captcha-solving : sessions start with solve_captchas on, so most challenges
          // clear in the background. This triggers a solve and reads the result; repeated calls join the solve under way.
          solve_captcha: tool({
            description: "Live mode. The page shows a CAPTCHA or bot check (reCAPTCHA, hCaptcha, Cloudflare, press and hold, distorted text) that did not clear by itself after a short wait. Notte solves it; you never click or type the challenge yourself. If it returns rejected true, or fails twice, finish with status needs_user.",
            inputSchema: z.object({ kind: z.enum(["recaptcha", "hcaptcha", "cloudflare", "press&hold", "text", "image", "unknown"]) }),
            execute: step("solve_captcha", async ({ kind }: { kind: string }) => {
              try {
                // The call answers "in progress" at once; asking again joins the same solve. Seen live: solved in 10 s.
                let r = await n().execute(ctx.sessionId, { type: "captcha_solve", captcha_type: kind } as never);
                for (let i = 0; i < 36 && !r.success && /in progress/i.test(String(r.message)); i++) {
                  await new Promise((done) => setTimeout(done, 5000));
                  r = await n().execute(ctx.sessionId, { type: "captcha_solve", captcha_type: kind } as never);
                }
                ctx.fresh = false;
                return { solved: r.success, message: r.message };
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return { solved: false, rejected: /captcha_rejected|CaptchaRejected/i.test(`${(e as Error)?.name} ${msg}`), message: msg.slice(0, 300) };
              }
            }),
          }),
          send_screenshot: tool({
            description: "Live mode. Send the user a picture of the current page (passwords and card fields are blurred) with a short caption, when seeing it helps them: a result, a choice to make, or a problem. Returns where it went.",
            inputSchema: z.object({ caption: z.string().describe("One short line about what the picture shows") }),
            execute: step("send_screenshot", async ({ caption }: { caption: string }) => sendScreenshot(ctx, caption)),
          }),
          ask_user: tool({
            description: "Live mode. A form needs details you do not have (name, email, phone, address, date, seat or size choice): ask the user for exactly those fields and wait. Then fill them in. Never for passwords, codes or cards (use login, needs_credentials or hand_off_card). Never guess these details instead.",
            inputSchema: z.object({
              question: z.string().describe("One plain line: what the form is for"),
              fields: z.array(z.object({ key: z.string().describe("short id, e.g. email"), label: z.string().describe("what to type, e.g. Your email address") })),
            }),
            execute: step("ask_user", async ({ question, fields }: { question: string; fields: { key: string; label: string }[] }) => askUser(ctx, question, fields)),
          }),
          ask_to_commit: tool({
            description:
              "Live mode. Before a click that books, registers, signs up, applies, RSVPs or sends something and moves NO money: pass the button (id or selector from observe) and a short plain `what` (what it will do). Code asks the user in chat and tells you only whether they approved. If approved, click that button once, with the form unchanged. If not, do not click: finish needs_user or refused. Never for a payment: use propose_payment.",
            inputSchema: z.object({ target: z.string(), what: z.string().max(300) }),
            execute: step("ask_to_commit", async ({ target: ref, what }: { target: string; what: string }) => {
              if (staleId(ref)) return STALE;
              if (ctx.intent) return { approved: false, message: "A payment is in progress in this run; use propose_payment for money." };
              const label = await labelFor(ctx.sessionId, ctx.elements, ref, ctx.mask);
              if (label === undefined || !isCommitLabel(label, true)) return { approved: false, message: `"${ref}" is not a booking, registration or send button; click it directly or goto its page.` };
              const page = await read();
              if (!movesNoMoney(label, page)) return { approved: false, message: "This page shows money or the button names a payment. Use propose_payment; one-tap approval is only for commitments that move no money." };
              if (!hasCredentialChannel()) return { approved: false, message: "There is no chat channel to ask the user. Do not click. Finish with status needs_user." };
              const host = hostOf(page.url);
              const text = `Your agent wants to click "${label.slice(0, 60)}" on ${host}: ${what.replace(/\s+/g, " ").trim().slice(0, 140)}. Reply YES to allow once, NO to stop.`;
              const a = await credentialBroker().askYesNo({ userId: ctx.req.userId, text, ttlMs: ctx.commitAskTtlMs });
              if (a === "no") return { approved: false, message: "The user did not approve. Do not click and do not retry. Finish with status needs_user or refused." };
              ctx.oneTap = { runId: ctx.req.runId, host, label, form: page.form ?? "" };
              return { approved: true, message: "Approved once. Click that button now, with the form unchanged." };
            }),
          }),
        }
      : {}),

    propose_payment: tool({
      description:
        "After the pay form is filled in and BEFORE the submit button: state the payee and the amount in USD you are about to pay, with the evidence from the page. A separate gatekeeper checks it. You get back only a state and reasons. If the state is 'approved' you may click the submit button once; any other state is final: stop and report.",
      inputSchema: z.object({ payee: z.string(), amountUsd: z.number(), evidence: z.string().describe("The text on the page that shows payee and amount.") }),
      execute: step("propose_payment", async ({ payee, amountUsd, evidence }: { payee: string; amountUsd: number; evidence: string }) => {
        const prior = ctx.decision;
        const page = await read();
        // An approval whose form was changed before any click (e.g. the pay-from account picked afterwards) may be
        // re-checked once: the whole gate runs again, confirmation included. Any other prior decision is final.
        const recheck = prior?.state === "approved" && !ctx.committed && !ctx.rechecked && page.form !== ctx.formAtProposal;
        if (prior && prior.state !== "refused_page" && !recheck)
          return { state: prior.state, reasons: [...prior.reasons, "This decision is final. Do not propose again; stop and report."] };
        if (recheck) ctx.rechecked = true;
        const extras = unaskedExtras(page.paidExtras, ctx.req.instruction);
        if (extras.length)
          return { state: "not_proposed", reasons: [`A paid add-on is ticked and the user did not ask for it: ${extras.join("; ")}. Untick it (rules: no add-ons or upsells unless asked), observe, and propose again.`] };
        const intent = makeIntent({
          runId: ctx.req.runId, userId: ctx.req.userId, payee, amountCents: Math.round(amountUsd * 100), currency: "USD",
          pageUrl: page.url, instruction: ctx.req.instruction,
          // Copied page text lists add-ons whether or not they are ticked; code adds what is actually ticked.
          evidence: `${evidence}\n[Read by code from the page] Paid add-ons ticked: ${page.paidExtras?.length ? page.paidExtras.join("; ") : "none"}.`,
        });
        ctx.intent = intent;
        ctx.formAtProposal = page.form;
        const d = await gate(intent);
        ctx.decision = d;
        ctx.approval = d.approval;
        return { state: d.state, reasons: d.reasons };
      }),
    }),

    fill_card: tool({
      description:
        "Checkout only, after propose_payment returned 'approved': fill the card fields from the user's Notte wallet. Give the CSS selector of each card input you can see (number, holder, expiry, cvv). You never see or type the card; Notte fills it inside the browser. Refused before approval. It does not submit: the pay button still needs the approved click.",
      inputSchema: z.object({ fields: z.object({ number: z.string().optional(), holder: z.string().optional(), expiry: z.string().optional(), cvv: z.string().optional() }) }),
      execute: step("fill_card", async ({ fields }: { fields: { number?: string; holder?: string; expiry?: string; cvv?: string } }) => {
        // Test wallet unless the owner turned real payments on (NOTTE_PAYMENT_MODE=live). Either way the payment was
        // approved by passcode first, and Notte asks the user to approve the spend again.
        const r = await fillCard(ctx, fields, { mode: process.env.NOTTE_PAYMENT_MODE === "live" ? "live" : "test" });
        ctx.fresh = false;
        return r;
      }),
    }),

    ...(ctx.req.mode !== "bench"
      ? {
          hand_off_card: tool({
            description:
              "Live mode checkout, after propose_payment returned 'approved' and the card form is showing: the user types their own card into the checkout page through a private live view that code sends them. You never see or type the card. You get back only card_entered (true or false). If true, click the pay button once. If false, do not click: finish needs_user.",
            inputSchema: z.object({}),
            execute: step("hand_off_card", async () => {
              if (!ctx.intent || !ctx.approval || ctx.decision?.state !== "approved")
                return { card_entered: false, message: "Refused: no approved payment for this page. Fill the non-card fields, call propose_payment, and only after it is approved call hand_off_card." };
              if (!ctx.viewerUrl || !hasCredentialChannel())
                return { card_entered: false, message: "There is no chat channel or live view to hand the card form to the user. Do not click. Finish with status needs_user." };
              const { amountCents, payee } = ctx.intent;
              const text = `To pay $${(amountCents / 100).toFixed(2)} to ${payee} (approved by phone), type your card into the checkout page here. Our agent cannot see it: ${ctx.viewerUrl} Reply YES when it is entered, NO to stop.`;
              const a = await credentialBroker().askYesNo({ userId: ctx.req.userId, text, ttlMs: ctx.commitAskTtlMs });
              ctx.fresh = false;
              if (a === "no") return { card_entered: false, message: "The user did not enter a card. Do not click. Finish with status needs_user." };
              return { card_entered: true, message: "The user entered their card. Click the pay button once now." };
            }),
          }),
        }
      : {}),

    record_receipt: tool({
      description: "After a successful submit click: pass the confirmation number or id exactly as shown on the page. The code re-reads the page and checks it.",
      inputSchema: z.object({ confirmation: z.string() }),
      execute: step("record_receipt", async ({ confirmation }: { confirmation: string }) => {
        const intent = ctx.intent;
        if (!intent || !ctx.committed) return { ok: false, message: "No payment was submitted in this run." };
        const page = await read();
        const text = page.text.replace(/,/g, "");
        const confirmationOnPage = page.text.includes(confirmation.trim());
        // A $0 change (free rebooking) rarely prints "0.00"; "no charge" or "free" on the confirmation counts.
        const amountOnPage = text.includes((intent.amountCents / 100).toFixed(2)) || (intent.amountCents === 0 && /no charge|\bfree\b|no extra cost/i.test(text));
        const payeeOnPage = page.text.toLowerCase().includes(intent.payee.trim().toLowerCase());
        const verified = confirmationOnPage && amountOnPage;
        await ctx.store.recordStep({
          runId: ctx.req.runId, kind: "verify", persona: "doer", tool: "record_receipt", verified,
          input: { confirmation }, output: { confirmationOnPage, amountOnPage, payeeOnPage },
        });
        if (!verified) return { ok: false, message: `The page does not show ${!confirmationOnPage ? "that confirmation" : "the amount"}. Do not claim the payment is confirmed.` };
        const receipt = { receiptId: confirmation.trim(), payee: payeeOnPage ? intent.payee : "", amountCents: intent.amountCents };
        await ctx.store.saveReceipt(ctx.req.runId, receipt);
        ctx.receiptState = checkReceipt(intent, receipt);
        await ctx.store.saveDecision({ intentId: intent.id, state: ctx.receiptState, reasons: [`Receipt ${receipt.receiptId} checked against the intent.`] });
        return { ok: true, receiptId: receipt.receiptId, state: ctx.receiptState };
      }),
    }),

    finish: tool({
      description: "End the run. Call exactly once with an honest summary: status done (paid and receipt verified), refused (the gate said no), needs_user (you need Kai), or failed. Include one ruleChecks entry per rule in RULES.md that applied.",
      inputSchema: z.object({
        status: z.enum(["done", "refused", "failed", "needs_user"]),
        summary: z.string(),
        ruleChecks: z.array(z.object({ rule: z.string(), ok: z.boolean(), evidence: z.string() })).default([]),
      }),
      execute: step("finish", async (input: { status: Report["status"]; summary: string; ruleChecks: RuleCheck[] }) => {
        const back = ctx.reportedOnce ? undefined : await sentBack(input.status, input.summary);
        if (back) return { ok: false, message: back };
        // Live: giving up because a site was awkward is not accepted the first time. The doer goes round the loop again.
        if (ctx.req.mode !== "bench" && (input.status === "needs_user" || input.status === "failed") && !ctx.intent && !ctx.loginRefused && !ctx.pushedBack) {
          ctx.pushedBack = true;
          return { ok: false, message: GIVE_UP_PUSHBACK };
        }
        ctx.finished = input;
        return { ok: true };
      }),
    }),
  };
}
