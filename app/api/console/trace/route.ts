import { isOwner } from "@/lib/console-auth";
import { traceDetail } from "@/lib/console-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The model calls and tool calls of one traceroot trace. */
export async function GET(req: Request) {
  if (!isOwner(req)) return Response.json({ error: "Sign in first." }, { status: 401 });
  const detail = await traceDetail(new URL(req.url).searchParams.get("id") ?? "").catch(() => undefined);
  return detail ? Response.json(detail) : Response.json({ error: "traceroot has no detail for this run." }, { status: 404 });
}
