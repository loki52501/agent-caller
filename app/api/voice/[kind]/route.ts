// Twilio voice webhooks: /api/voice/answer | gather | status?token=...
import { dispatchVoice } from "@/lib/channels/voice/dispatch";
import { getVoiceDeps } from "@/lib/channels/voice/deps";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: { params: Promise<{ kind: string }> }) {
  const deps = getVoiceDeps();
  const publicBaseUrl = process.env.PUBLIC_BASE_URL;
  if (!deps || !publicBaseUrl) return new Response("voice not configured", { status: 503 });
  const { kind } = await ctx.params;
  const url = new URL(req.url);
  const out = await dispatchVoice(
    {
      kind, token: url.searchParams.get("token") ?? undefined, path: url.pathname, query: url.search,
      rawBody: await req.text(), signature: req.headers.get("x-twilio-signature"),
    },
    { store: deps.store, publicBaseUrl },
    process.env.TWILIO_AUTH_TOKEN,
  );
  return new Response(out.body, { status: out.status, headers: { "Content-Type": out.contentType } });
}
