import { isOwner } from "@/lib/console-auth";
import { setModel } from "@/lib/console-data";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!isOwner(req)) return Response.json({ error: "Sign in first." }, { status: 401 });
  const { role, model } = (await req.json().catch(() => ({}))) as { role?: string; model?: string | null };
  try {
    await setModel(role ?? "", model ?? null);
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 400 });
  }
}
