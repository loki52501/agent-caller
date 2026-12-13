// Runs beside Postgres in the database machine, on the one published port.
//   POST /rpc { target: "store" | "memory", method, args }  -> the Store and Memory, over plain HTTPS
//   WebSocket upgrade                                       -> the raw Postgres tunnel for laptops
// A smol machine cannot open a WebSocket to another machine, only make HTTPS requests,
// so this is how the agent's machine reaches the database. smol's bridge checks the
// caller's key before any request arrives here.
import http from "node:http";
import net from "node:net";
import { WebSocketServer, createWebSocketStream } from "ws";
import { PgMemory } from "./memory";
import { PgStore } from "./pg";

const PORT = Number(process.env.RPC_PORT || 8080);
const store = new PgStore();
const memory = new PgMemory();

const allowed = {
  store: ["startRun", "finishRun", "latestRun", "recordStep", "spentTodayCents", "saveIntent", "saveDecision", "consumeApproval", "saveReceipt", "findReceipt", "checkPasscode", "lessonsFor", "setViewer"],
  memory: ["recall", "remember", "forget", "history", "appendTurn"],
} as const;
const targets = { store, memory } as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>;

const server = http.createServer(async (req, res) => {
  const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "GET" && req.url?.endsWith("/health")) return send(200, { ok: true });
  if (req.method !== "POST" || !req.url?.endsWith("/rpc")) return send(404, { error: "not found" });
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { target, method, args } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { target: keyof typeof allowed; method: string; args: unknown[] };
    if (!(allowed[target] as readonly string[] | undefined)?.includes(method)) return send(400, { error: "unknown method" });
    const result = await targets[target][method](...(args ?? []));
    send(200, { result: result ?? null });
  } catch (e) {
    // The message only. Arguments can hold a passcode and are never logged or echoed.
    send(500, { error: (e as Error).message });
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    const tcp = net.connect(5432, "127.0.0.1");
    const duplex = createWebSocketStream(ws);
    duplex.pipe(tcp).pipe(duplex);
    const close = () => {
      tcp.destroy();
      ws.terminate();
    };
    tcp.on("error", close);
    duplex.on("error", close);
    tcp.on("close", close);
    ws.on("close", close);
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`store rpc and postgres relay listening on ${PORT}`));
