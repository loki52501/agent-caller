import { checkLogin, noteWrongTry, sessionCookie, tooManyTries } from "@/lib/console-auth";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const who = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
  if (tooManyTries(who)) return Response.json({ error: "Too many wrong tries. Wait ten minutes." }, { status: 429 });
  const { name, password } = (await req.json().catch(() => ({}))) as { name?: string; password?: string };
  if (!checkLogin(name ?? "", password ?? "")) {
    noteWrongTry(who);
    return Response.json({ error: "That name or password is not right." }, { status: 401 });
  }
  return Response.json({ ok: true }, { headers: { "set-cookie": sessionCookie() } });
}
