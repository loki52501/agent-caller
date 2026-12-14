// Live-mode tools that reach the user through Lokesh's userChannel(): a screenshot of the page, and a form question.
import { userChannel, type FormField } from "../../../channels/user-channel";
import { evalRaw } from "./page";
import type { DoerCtx } from "./tools";

/** Hides passwords and card fields while the screenshot is taken (the data-smol-hide style is removed after). */
const HIDE = `(() => { const s = document.createElement('style'); s.id = 'smol-hide'; s.textContent = 'input[type=password], input[autocomplete^=cc-], input[name*=card i], input[name*=cvv i], input[name*=cvc i], input[id*=card i], input[id*=cvv i], input[id*=cvc i], iframe[src*=card i], iframe[name*=card i] { filter: blur(12px) !important; color: transparent !important; }'; document.head.appendChild(s); return JSON.stringify(true); })()`;
const UNHIDE = `(() => { document.getElementById('smol-hide')?.remove(); return JSON.stringify(true); })()`;

export async function notteScreenshot(sessionId: string): Promise<Uint8Array> {
  const base = process.env.NOTTE_API_URL?.replace(/\/$/, "") ?? "https://api.notte.cc";
  const r = await fetch(`${base}/sessions/${sessionId}/page/screenshot`, { method: "POST", headers: { Authorization: `Bearer ${process.env.NOTTE_API_KEY}` } });
  if (!r.ok) throw new Error(`Notte screenshot: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export async function sendScreenshot(ctx: DoerCtx, caption: string, shoot: (sid: string) => Promise<Uint8Array> = notteScreenshot) {
  const ch = userChannel();
  if (!ch) return { sent: false, via: "none" as const, message: "No chat channel is running. Describe the page in your report instead." };
  await evalRaw(ctx.sessionId, HIDE);
  let image: Uint8Array;
  try {
    image = await shoot(ctx.sessionId);
  } finally {
    await evalRaw(ctx.sessionId, UNHIDE).catch(() => undefined);
  }
  const r = await ch.sendImage(ctx.req.userId, image, caption.replace(/\s+/g, " ").trim().slice(0, 200));
  return { ...r, message: r.sent ? "The user has the screenshot." : "The user's channel cannot take pictures; they were told so." };
}

const SECRET = /pass(word|code)?|pin\b|otp|one.?time|cvv|cvc|card|expir|ssn|social.?security|security.?code|login|username/i;

export async function askUser(ctx: DoerCtx, question: string, fields: FormField[]) {
  // A choice between options is not a secret, even when an option mentions a card or a pass.
  const bad = fields.find((f) => f.key !== "choice" && (SECRET.test(f.key) || SECRET.test(f.label)));
  if (bad) return { answered: false, why: `"${bad.label}" is a login, passcode or card field. Use login or needs_credentials for logins and hand_off_card for cards; never ask_user.` };
  if (fields.length === 0 || fields.length > 8) return { answered: false, why: "Ask for 1 to 8 fields." };
  const ch = userChannel();
  if (!ch) return { answered: false, why: "No chat channel is running. Finish with status needs_user and list the details you need." };
  const r = await ch.ask(ctx.req.userId, question.replace(/\s+/g, " ").trim().slice(0, 300), fields.map((f) => ({ key: f.key, label: f.label.trim().slice(0, 900) })));
  return r.answered ? { answered: true, answers: r.answers } : { answered: false, why: `${r.why}. Do not guess the details: finish with status needs_user.` };
}
