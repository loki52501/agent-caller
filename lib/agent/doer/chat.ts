// Messages to Kai on BayChat, posted by code. The doer cannot click BayChat's Send button (it is a commit button),
// so the post is an in-page form POST through the doer's own Notte session: same cookies, same sign-in.
import type { ChatPost } from "../../trust/confirmers/chat";
import { evalRaw, parseEvaluated } from "./page";
import { siteUrl, type DoerCtx } from "./tools";

const SITE = "baychat";
const CONTACT = "kai";

type Chat = { sender: string; text: string };
type Posted = { sent: boolean; needsLogin?: boolean; error?: string; chat: Chat[] };

/** Reads the chat thread out of a BayChat page: every message's sender and text, in order. */
const READ_THREAD = `(html) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('p')]
  .filter((p) => p.querySelector('b'))
  .map((p) => ({ sender: p.querySelector('b').textContent.replace(/:$/, '').trim(), text: (p.querySelector('span[style]') || p).textContent.trim() }))`;

const form = (fields: Record<string, string>) => `new URLSearchParams(${JSON.stringify(fields)})`;

/** One async in-page request. `body` null means a GET. Resolves to JSON: { url, html }. */
const request = (url: string, body: Record<string, string> | null) => `(async () => {
  const read = ${READ_THREAD};
  try {
    const r = await fetch(${JSON.stringify(url)}, ${body ? `{ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: ${form(body)} }` : `{ credentials: 'same-origin' }`});
    const html = await r.text();
    const needsLogin = /type=["']?password/i.test(html);
    return JSON.stringify({ sent: r.ok && !needsLogin, needsLogin, chat: needsLogin ? [] : read(html) });
  } catch (e) {
    return JSON.stringify({ sent: false, error: String(e), chat: [] });
  }
})()`;

export const SEND_JS = (url: string, body: string) => request(url, { body });
export const LOGIN_JS = (url: string, username: string, password: string, next: string) => request(url, { username, password, next });

/** Everything Kai wrote after the last message we sent. */
export function repliesAfterOurs(chat: Chat[]): string {
  const ours = chat.map((m) => m.sender).lastIndexOf("You");
  return chat.slice(ours + 1).filter((m) => m.sender !== "You").map((m) => m.text).join("\n");
}

/** Posts `text` to Kai. Signs in with the vault entry first when the thread asks for a login. */
export async function postToKai(ctx: DoerCtx, text: string): Promise<{ sent: boolean; reply: string; error?: string }> {
  const run = async (code: string): Promise<Posted> =>
    parseEvaluated<Posted>(await evalRaw(ctx.sessionId, code)) ?? { sent: false, error: "no result from the page", chat: [] };
  const send = siteUrl(`http://${SITE}.example/c/${CONTACT}/send`);
  let r = await run(SEND_JS(send, text));
  if (r.needsLogin) {
    const cred = ctx.vault.sites[SITE];
    if (!cred) return { sent: false, reply: "", error: "BayChat asked for a login and the vault has none." };
    const login = await run(LOGIN_JS(siteUrl(`http://${SITE}.example/login`), cred.username, cred.password, "/"));
    if (login.needsLogin) return { sent: false, reply: "", error: "BayChat sign-in did not work." };
    r = await run(SEND_JS(send, text));
  }
  return { sent: r.sent, reply: r.sent ? repliesAfterOurs(r.chat) : "", ...(r.error ? { error: r.error } : {}) };
}

/** The poster the ChatConfirmer gets: Kai's reply text, or "" when the message did not go through. */
export function chatPoster(ctx: DoerCtx): ChatPost {
  return async (text) => (await postToKai(ctx, text)).reply;
}
