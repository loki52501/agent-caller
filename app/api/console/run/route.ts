import { isOwner } from "@/lib/console-auth";
import { runDetail } from "@/lib/console-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isOwner(req)) return Response.json({ error: "Sign in first." }, { status: 401 });
  const detail = await runDetail(new URL(req.url).searchParams.get("id") ?? "").catch(() => undefined);
  return detail ? Response.json(detail) : Response.json({ error: "No such run." }, { status: 404 });
}
