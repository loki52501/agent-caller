import { isOwner } from "@/lib/console-auth";
import { consoleData } from "@/lib/console-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isOwner(req)) return Response.json({ error: "Sign in first." }, { status: 401 });
  try {
    return Response.json(await consoleData());
  } catch (e) {
    console.error(`[console] ${(e as Error).message}`);
    return Response.json({ error: "The database could not be reached. Is the tunnel running?" }, { status: 502 });
  }
}
