// Owner-only login for the monitoring console: one name and password from .env, a signed
// session cookie, and a limit on wrong tries. Nothing here touches the user accounts.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const COOKIE = "console_session";
const HOURS = 12;
const sha = (s: string) => createHash("sha256").update(s).digest();
const equal = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));
const secret = () => {
  const s = process.env.CONSOLE_SESSION_SECRET?.trim();
  if (!s) throw new Error("CONSOLE_SESSION_SECRET is not set");
  return s;
};
const sign = (payload: string) => createHmac("sha256", secret()).update(payload).digest("hex");

/** True when the name and password are the owner's. Both are compared in constant time. */
export function checkLogin(name: string, password: string): boolean {
  const user = process.env.CONSOLE_USER?.trim();
  const pass = process.env.CONSOLE_PASSWORD?.trim();
  if (!user || !pass) return false;
  const okUser = equal(name.trim().toLowerCase(), user.toLowerCase());
  // Spaces picked up when pasting are not part of the password.
  const okPass = equal(password.trim(), pass);
  return okUser && okPass;
}

export function sessionCookie(now = Date.now()): string {
  const exp = String(now + HOURS * 3600_000);
  return `${COOKIE}=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${HOURS * 3600}`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;

/** True when the request carries a session cookie we signed that has not expired. */
export function isOwner(req: Request, now = Date.now()): boolean {
  const raw = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return false;
  const [exp, mac] = raw.split(".");
  if (!exp || !mac || Number(exp) < now) return false;
  try {
    return timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(sign(exp), "hex"));
  } catch {
    return false;
  }
}

// Five wrong tries from one address in ten minutes, then wait.
const tries = new Map<string, number[]>();
export function tooManyTries(who: string, now = Date.now()): boolean {
  return (tries.get(who) ?? []).filter((t) => now - t < 600_000).length >= 5;
}
export function noteWrongTry(who: string, now = Date.now()) {
  tries.set(who, [...(tries.get(who) ?? []).filter((t) => now - t < 600_000), now]);
}
