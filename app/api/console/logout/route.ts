import { clearCookie } from "@/lib/console-auth";

export const runtime = "nodejs";

export async function POST() {
  return Response.json({ ok: true }, { headers: { "set-cookie": clearCookie() } });
}
