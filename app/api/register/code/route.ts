import { accounts, allowCode, asResponse } from "@/accounts/web";

export const runtime = "nodejs";

/** Texts a sign-up code to the invite's phone. */
export async function POST(req: Request) {
  try {
    const { token } = (await req.json()) as { token?: string };
    if (!token) return Response.json({ error: "The invite link is incomplete." }, { status: 400 });
    if (!allowCode(token)) return Response.json({ error: "Too many codes requested. Wait ten minutes and try again." }, { status: 429 });
    await accounts().sendPhoneCode(token);
    return Response.json({ ok: true });
  } catch (e) {
    return asResponse(e);
  }
}
