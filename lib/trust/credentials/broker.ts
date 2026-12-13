import { randomInt } from "node:crypto";
import type { Step } from "@/contracts/types";

export type CredFields = { user: string; pass: string; submit?: string };
export type CredState = "pending" | "filled" | "refused" | "cancelled" | "expired";

export type CredRequest = {
  code: string;
  runId: string;
  userId: string;
  host: string;
  fields: CredFields;
  expiresAt: number;
  badReplies: number;
  state: CredState;
};

export type LoginReason = "filled" | "expired" | "cancelled" | "host_changed" | "fill_failed";
export type LoginResult = { filled: boolean; reason: LoginReason };

export type CredentialDeps = {
  send(userId: string, text: string): Promise<void>;
  deleteMessage?(ref: unknown): Promise<void>;
  currentHost(runId: string): Promise<string>;
  fill(req: CredRequest, values: { username: string; password: string }): Promise<boolean>;
  now(): number;
  recordStep(step: Step): Promise<void> | void;
};

export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const TTL_MS = 5 * 60 * 1000;
export const MAX_BAD_REPLIES = 3;
export const FORMAT_REPLY = "That did not match the format. Please send it again.";
const WRONG_CODE_REPLY = "That code did not match a waiting login request.";
const OK_REPLY = "Got it. Filling it in now.";

export function requestMessage(host: string, code: string): string {
  return [
    `${host} is asking me to log in.`,
    "Reply in exactly this format within 5 minutes:",
    "",
    `LOGIN ${code}`,
    "user: your username",
    "pass: your password",
    "",
    "I will type it straight into the page. No AI model sees it. Delete your reply afterwards.",
  ].join("\n");
}

function makeCode(): string {
  let code = "";
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

type Parsed = { code: string; username: string; password: string } | null;

function parseLogin(text: string): Parsed {
  const lines = text.trimStart().split(/\r?\n/);
  if (lines.length !== 3) return null;
  const [l1, l2, l3] = lines;
  if (!l1.startsWith("LOGIN ") || !l2.startsWith("user: ") || !l3.startsWith("pass: ")) return null;
  const code = l1.slice(6);
  const username = l2.slice(6);
  const password = l3.slice(6);
  if (!code || /\s/.test(code) || !username || !password) return null;
  return { code, username, password };
}

export function isLoginMessage(text: string): boolean {
  return /^LOGIN(\s|$)/.test(text.trimStart());
}

export function createCredentialBroker(deps: CredentialDeps) {
  const pending = new Map<string, { req: CredRequest; settle: (r: LoginResult) => void }>();
  const masks = new Map<string, string[]>();

  function finish(userId: string, state: CredState, reason: LoginReason) {
    const entry = pending.get(userId);
    if (!entry) return;
    pending.delete(userId);
    entry.req.state = state;
    entry.settle({ filled: state === "filled", reason });
  }

  async function requestLogin(args: {
    runId: string; userId: string; host: string; fields: CredFields;
  }): Promise<LoginResult> {
    const { runId, userId, host, fields } = args;
    if (pending.has(userId)) finish(userId, "cancelled", "cancelled");
    const req: CredRequest = {
      code: makeCode(), runId, userId, host, fields,
      expiresAt: deps.now() + TTL_MS, badReplies: 0, state: "pending",
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await new Promise<LoginResult>((resolve) => {
      const settle = (r: LoginResult) => { clearTimeout(timer); resolve(r); };
      pending.set(userId, { req, settle });
      timer = setTimeout(() => {
        if (pending.get(userId)?.req === req) finish(userId, "expired", "expired");
      }, TTL_MS);
      deps.send(userId, requestMessage(host, req.code)).catch(() => {
        if (pending.get(userId)?.req === req) finish(userId, "cancelled", "cancelled");
      });
    });
    if (result.filled) masks.set(runId, [fields.user, fields.pass]);
    await deps.recordStep({
      runId, kind: "tool_call", persona: "doer", tool: "credentials_filled",
      input: { host, fields: [fields.user, fields.pass, ...(fields.submit ? [fields.submit] : [])] },
      output: { filled: result.filled, reason: result.reason },
    });
    return result;
  }

  function bad(userId: string, req: CredRequest | undefined, reply: string) {
    if (req) {
      req.badReplies += 1;
      if (req.badReplies >= MAX_BAD_REPLIES) finish(userId, "cancelled", "cancelled");
    }
    return { consumed: true, reply };
  }

  function intercept(msg: { userId: string; text: string; ref?: unknown }): { consumed: boolean; reply?: string } {
    if (!isLoginMessage(msg.text)) return { consumed: false };
    const { userId } = msg;
    const entry = pending.get(userId);
    const req = entry?.req;
    const parsed = parseLogin(msg.text);
    if (!parsed) return bad(userId, req, FORMAT_REPLY);
    if (!req) return bad(userId, undefined, WRONG_CODE_REPLY);
    if (deps.now() >= req.expiresAt) {
      finish(userId, "expired", "expired");
      return { consumed: true, reply: WRONG_CODE_REPLY };
    }
    if (parsed.code !== req.code) return bad(userId, req, WRONG_CODE_REPLY);

    pending.delete(userId); // single use
    void complete(req, parsed.username, parsed.password, msg.ref, entry!.settle);
    return { consumed: true, reply: OK_REPLY };
  }

  async function complete(
    req: CredRequest, username: string, password: string, ref: unknown,
    settle: (r: LoginResult) => void,
  ) {
    let values: { username: string; password: string } | null = { username, password };
    let outcome: { state: CredState; reason: LoginReason } = { state: "refused", reason: "fill_failed" };
    try {
      if ((await deps.currentHost(req.runId)) !== req.host) {
        outcome = { state: "refused", reason: "host_changed" };
      } else if (await deps.fill(req, values)) {
        outcome = { state: "filled", reason: "filled" };
      }
    } catch {
      outcome = { state: "refused", reason: "fill_failed" };
    }
    values = null;
    if (ref !== undefined && deps.deleteMessage) {
      try { await deps.deleteMessage(ref); } catch { /* best effort */ }
    }
    req.state = outcome.state;
    settle({ filled: outcome.state === "filled", reason: outcome.reason });
  }

  function maskSelectors(runId: string): string[] {
    return [...(masks.get(runId) ?? [])];
  }

  return { requestLogin, intercept, maskSelectors };
}

export type CredentialBroker = ReturnType<typeof createCredentialBroker>;

/** JS expression to run in the page before reading text: blanks the filled inputs and every password input. */
export function MASK_INPUTS_JS(selectors: string[]): string {
  const sel = JSON.stringify([...selectors, "input[type=password]"].join(","));
  return `(function(){document.querySelectorAll(${sel}).forEach(function(e){e.setAttribute("value","");e.value="";});})()`;
}
