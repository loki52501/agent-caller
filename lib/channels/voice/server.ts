// Standalone webhook server for CLI runs where no Next server is up.
import http from "node:http";
import { dispatchVoice } from "./dispatch";
import { getVoiceDeps } from "./deps";

export function serveVoiceWebhooks(port: number): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const deps = getVoiceDeps();
    const publicBaseUrl = process.env.PUBLIC_BASE_URL;
    const url = new URL(req.url ?? "/", "http://local");
    const m = url.pathname.match(/^\/api\/voice\/(answer|gather|status)$/);
    if (req.method !== "POST" || !m || !deps || !publicBaseUrl) {
      res.writeHead(deps && publicBaseUrl ? 404 : 503).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const out = await dispatchVoice(
      {
        kind: m[1], token: url.searchParams.get("token") ?? undefined, path: url.pathname, query: url.search,
        rawBody: Buffer.concat(chunks).toString("utf8"), signature: (req.headers["x-twilio-signature"] as string | undefined) ?? null,
      },
      { store: deps.store, publicBaseUrl },
      process.env.TWILIO_AUTH_TOKEN,
    );
    res.writeHead(out.status, { "Content-Type": out.contentType }).end(out.body);
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
