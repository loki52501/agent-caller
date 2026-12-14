// Linking a user's own accounts, asked for in a conversation on any channel:
//   channel -> talking model (link_site, link_payment) -> this runner (Notte primitives) -> store (memory)
// link_site: a plain form in the user's own chat. They reply "LOGIN <code> / user: / pass:"; code reads the reply,
//   saves it in the user's own Notte vault and deletes the message. No model sees it, and no web page is opened.
//   Later chores sign in from the vault, where Notte types the real values inside the browser.
// link_payment: Notte's payment wallet link (Stripe Link). They add the card on Notte's page; we never see it.
import { randomInt } from "node:crypto";

export type LinkDeps = {
  /** Message to the user's Telegram chat. False when they have none. */
  send: (userId: string, text: string) => Promise<boolean>;
  /** Saves a login in the user's own Notte vault, creating the vault if needed. */
  saveLogin: (userId: string, url: string, login: { username: string; password: string }) => Promise<void>;
  /** Saves a card in the user's own Notte vault, creating the vault if needed. */
  saveCard?: (userId: string, card: { holder: string; number: string; expiry: string; cvc: string }) => Promise<void>;
  /** Removes the user's reply from the chat, best effort. */
  deleteMessage?: (ref: unknown) => Promise<void>;
  wallet: {
    status: () => Promise<{ status: string; connection_url?: string | null; connection_phrase?: string | null }>;
    connect: (mode: "test" | "live") => Promise<{ status: string; connection_url?: string | null; connection_phrase?: string | null }>;
  };
  /** Notte has one wallet per account, so one user owns it. */
  walletOwner: () => string;
  mode?: "test" | "live";
  /** Store: what was linked, so the talking model knows next time. Never the login itself. */
  remember: (userId: string, key: string, value: string) => Promise<void>;
  now?: () => number;
  code?: () => string;
};

const TTL_MS = 10 * 60_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeCode = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

/** The form the user fills in, in their own chat. Same shape as the login request a running chore sends. */
export function loginForm(host: string, code: string): string {
  return [
    `To save your login for ${host}, reply in exactly this format within 10 minutes:`,
    "",
    `LOGIN ${code}`,
    "user: your username or email",
    "pass: your password",
    "",
    "I read it with code, keep it in your private vault and delete your reply. No AI model sees it.",
  ].join("\n");
}

function parseReply(text: string): { code: string; username: string; password: string } | undefined {
  const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // The LOGIN line may be left out: a reply with just the two lines answers the form that is open.
  if (lines.length === 2) lines.unshift("LOGIN -");
  if (lines.length !== 3) return undefined;
  const code = /^LOGIN\s+(\S+)$/i.exec(lines[0])?.[1];
  const username = /^user(?:name)?\s*:\s*(.+)$/i.exec(lines[1])?.[1];
  const password = /^pass(?:word)?\s*:\s*(.+)$/i.exec(lines[2])?.[1];
  return code && username && password ? { code: code.toUpperCase(), username, password } : undefined;
}

/** The card form the user fills in, in their own chat. */
export function cardForm(code: string): string {
  return [
    "To save your card, reply in exactly this format within 10 minutes:",
    "",
    `CARD ${code}`,
    "name: name on the card",
    "number: the card number",
    "expiry: MM/YY",
    "cvc: the security code",
    "",
    "I read it with code, keep it in your private vault and delete your reply. No AI model sees it, and every payment still needs your approval.",
  ].join("\n");
}

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
};

/** Reads a CARD reply. `problem` says what to fix without repeating any of the card back. */
export function parseCard(text: string): { code?: string; card?: { holder: string; number: string; expiry: string; cvc: string }; problem?: string } {
  const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const code = /^CARD\s+(\S+)$/i.exec(lines[0] ?? "")?.[1]?.toUpperCase();
  const field = (re: RegExp) => lines.map((l) => re.exec(l)?.[1]?.trim()).find(Boolean);
  const holder = field(/^name(?: on (?:the )?card)?\s*[:=]\s*(.+)$/i);
  const number = (field(/^(?:card ?)?(?:number|no\.?)\s*[:=]\s*([\d -]+)$/i) ?? "").replace(/\D/g, "");
  const exp = /^(\d{1,2})\s*[\/-]\s*(\d{2}|\d{4})$/.exec(field(/^exp(?:iry|iration|ires)?(?: date)?\s*[:=]\s*(.+)$/i) ?? "");
  const cvc = field(/^(?:cvc|cvv|security code)\s*[:=]\s*(\d{3,4})$/i);
  if (!holder) return { code, problem: "the name line is missing" };
  if (!luhn(number)) return { code, problem: "the card number does not look right" };
  if (!exp || Number(exp[1]) < 1 || Number(exp[1]) > 12) return { code, problem: "the expiry should be MM/YY" };
  if (!cvc) return { code, problem: "the security code should be 3 or 4 digits" };
  return { code, card: { holder, number, expiry: `${exp[1].padStart(2, "0")}/${exp[2].slice(-2)}`, cvc } };
}

const CARD_LIKE = /(?:\d[ -]?){13,19}/;

export function createLinks(deps: LinkDeps) {
  const openCards = new Map<string, { code: string; at: number; tries: number }>();

  async function linkCard(userId: string): Promise<string> {
    if (!deps.saveCard) return "Saving a card is not available here. Nothing was sent.";
    const code = (deps.code ?? makeCode)();
    const sent = await deps.send(userId, cardForm(code));
    if (!sent) return "They have no Telegram chat connected, so nothing was sent. Tell them to open Telegram, message the agent's bot and send their mobile number to connect it.";
    openCards.set(userId, { code, at: (deps.now ?? Date.now)(), tries: 0 });
    return "A card form was sent to their Telegram chat. Tell them to reply there in the format shown. Do not ask for the card here, and never repeat a card number.";
  }

  /** Runs before any model: takes the CARD reply, or deletes a card number sent with no form open. */
  async function cardIntercept(m: { userId: string; text: string; ref?: unknown }): Promise<{ consumed: boolean; reply?: string }> {
    // A reply to an open form, a message laid out like the form, or a stray card number. "Card form please" is none of these.
    const formOpen = openCards.has(m.userId);
    const laidOut = /^\s*CARD\s+\S+\s*$/im.test(m.text.split(/\r?\n/)[0] ?? "") && /(^|\n)\s*(card ?)?(number|no\.?)\s*[:=]/i.test(m.text);
    const stray = CARD_LIKE.test(m.text) && /\b(cvc|cvv|expir|card)/i.test(m.text);
    const isCard = stray || laidOut || (formOpen && /^\s*CARD(\s|$)/i.test(m.text));
    if (!isCard) return { consumed: false };
    if (m.ref) await deps.deleteMessage?.(m.ref).catch(() => {});
    const p = openCards.get(m.userId);
    if (!p || (deps.now ?? Date.now)() - p.at > TTL_MS) {
      openCards.delete(m.userId);
      return { consumed: true, reply: "I deleted that message: no card form is open, so I did not keep it. Ask me to add a card first, then reply to the form I send." };
    }
    const got = parseCard(m.text);
    if (!got.card || (got.code && got.code !== p.code)) {
      p.tries += 1;
      if (p.tries >= 3) {
        openCards.delete(m.userId);
        return { consumed: true, reply: "That did not match three times, so I stopped and kept nothing. Ask me to add a card again." };
      }
      return { consumed: true, reply: `I could not read that (${got.card ? "the code on the first line is not the one I sent" : got.problem}). I deleted your message. Please send it again:\n\nCARD ${p.code}\nname: name on the card\nnumber: the card number\nexpiry: MM/YY\ncvc: the security code` };
    }
    openCards.delete(m.userId);
    try {
      await deps.saveCard!(m.userId, got.card);
    } catch {
      return { consumed: true, reply: "I could not save the card just now. Nothing was kept. Ask me to add a card again." };
    }
    await deps.remember(m.userId, "saved card", `a card ending ${got.card.number.slice(-4)} is in the user's vault`).catch(() => {});
    return { consumed: true, reply: `Saved your card ending ${got.card.number.slice(-4)} in your vault and deleted your message. I will use it at checkout only after you approve each payment.` };
  }

  const open = new Map<string, { url: string; host: string; code: string; at: number; tries: number }>();
  const now = deps.now ?? Date.now;

  async function linkSite(userId: string, site: string): Promise<string> {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
    } catch {
      return "That is not a website address. Ask them which site, for example chase.com.";
    }
    if (url.protocol !== "https:" || !url.hostname.includes(".")) return "Only https sites can be linked. Ask them for the site's address, for example chase.com.";
    const code = (deps.code ?? makeCode)();
    const sent = await deps.send(userId, loginForm(url.host, code));
    if (!sent) return "They have no Telegram chat connected, so nothing was sent. Tell them to open Telegram, message the agent's bot and send their mobile number to connect it.";
    open.set(userId, { url: `https://${url.host}/`, host: url.host, code, at: now(), tries: 0 });
    return `A login form for ${url.host} was sent to their Telegram chat. Tell them to reply there in the format shown. Do not ask for the login here.`;
  }

  /** method "form": a card form in the chat, saved to the user's vault. method "link": Notte's wallet page (Stripe Link). */
  async function linkPayment(userId: string, method: "form" | "link" = "link"): Promise<string> {
    // The wallet page is one per agent account. Anyone else gets the form, which saves a card in their own vault.
    if (method === "form" || userId !== deps.walletOwner()) return linkCard(userId);
    if (userId !== deps.walletOwner())
      return "No card is stored for this user: the agent's card wallet is one per agent account and belongs to another user. Tell them that when a payment needs a card, they get a private live link at that moment and type the card themselves. Nothing was sent.";
    const have = await deps.wallet.status().catch(() => undefined);
    if (have?.status === "connected") return "Their payment wallet is already linked. Nothing was sent.";
    const w = have?.status === "awaiting_connection" && have.connection_url ? have : await deps.wallet.connect(deps.mode ?? "test");
    if (!w.connection_url) return `Notte gave no link (wallet status ${w.status}). Nothing was sent.`;
    const sent = await deps.send(userId, `Open this link to add your card to your payment wallet: ${w.connection_url}${w.connection_phrase ? `\nThe page should show this phrase: ${w.connection_phrase}` : ""}\nThe card is kept by the wallet, not by me. Every payment still needs your approval call and passcode.`);
    if (!sent) return "They have no Telegram chat or phone number to send the link to, so nothing was sent.";
    await deps.remember(userId, "payment wallet", `link sent (${deps.mode ?? "test"} mode)`).catch(() => {});
    return "The payment link was sent to their Telegram or phone. Tell them to open it and add their card there. Each payment still needs their approval call.";
  }

  /** Runs before any model and before the chore login handler: takes the LOGIN reply to an open form. */
  async function intercept(m: { userId: string; text: string; ref?: unknown }): Promise<{ consumed: boolean; reply?: string }> {
    let p = open.get(m.userId);
    if (p && now() - p.at > TTL_MS) {
      open.delete(m.userId);
      p = undefined;
    }
    const bare = /(^|\n)\s*pass(word)?\s*[:=]/i.test(m.text) && !/^\s*LOGIN(\s|$)/i.test(m.text);
    if (!p) {
      // A username and password sent with no form open: never let it reach a model or the conversation log.
      if (!bare) return { consumed: false };
      if (m.ref) await deps.deleteMessage?.(m.ref).catch(() => {});
      return { consumed: true, reply: "I deleted that message: no login form is open, so I did not keep it. Tell me the site first, for example: link linkedin.com. Then reply to the form I send." };
    }
    if (/^\s*cancel\s*[.!]?\s*$/i.test(m.text)) {
      open.delete(m.userId);
      return { consumed: true, reply: `Cancelled. Nothing was saved for ${p.host}.` };
    }
    if (!bare && !/^\s*LOGIN(\s|$)/i.test(m.text)) return { consumed: false };
    const got = parseReply(m.text);
    // A LOGIN reply for another code belongs to a running chore: let its handler take it.
    if (got && got.code !== "-" && got.code !== p.code) return { consumed: false };
    if (m.ref) await deps.deleteMessage?.(m.ref).catch(() => {});
    if (!got) {
      p.tries += 1;
      if (p.tries >= 3) {
        open.delete(m.userId);
        return { consumed: true, reply: "That did not match the format three times, so I stopped. Ask me to link the site again." };
      }
      return { consumed: true, reply: `That did not match the format. Please send it again:\n\nLOGIN ${p.code}\nuser: your username or email\npass: your password` };
    }
    open.delete(m.userId);
    try {
      await deps.saveLogin(m.userId, p.url, { username: got.username, password: got.password });
    } catch {
      return { consumed: true, reply: `I could not save the login for ${p.host} just now. Nothing was kept. Ask me to link it again.` };
    }
    await deps.remember(m.userId, `linked site ${p.host}`, "login saved in the user's vault").catch(() => {});
    return { consumed: true, reply: `Saved your login for ${p.host} in your vault and deleted your message. I will sign in with it when a chore needs ${p.host}.` };
  }

  const loginIntercept = intercept;
  /** Card replies first, then login replies. */
  const both = async (m: { userId: string; text: string; ref?: unknown }) => {
    const c = await cardIntercept(m);
    return c.consumed ? c : loginIntercept(m);
  };
  return { linkSite, linkPayment, linkCard, intercept: both };
}
