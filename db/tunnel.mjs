// Laptop end of the database tunnel. Listens on 127.0.0.1 and carries each
// Postgres connection inside a WebSocket to the relay on the smol cloud machine.
// Keep it running in its own terminal while you work.
//
//   npm run tunnel            then use  postgres://postgres:<SMOL_DB_PASSWORD>@127.0.0.1:55433/agent_caller
import net from "node:net";
import WebSocket, { createWebSocketStream } from "ws";
import { Machine } from "smolmachines";
import { NAME, RELAY_PORT, conn } from "./provision.mjs";

const LOCAL_PORT = Number(process.env.SMOL_DB_LOCAL_PORT || 55433);

const machine = await Machine.connect(NAME, conn);
const { wsUrl, headers } = machine.endpoint(RELAY_PORT);

const server = net.createServer((tcp) => {
  const ws = new WebSocket(wsUrl, { headers });
  const duplex = createWebSocketStream(ws);
  const close = () => { tcp.destroy(); ws.terminate(); };
  tcp.pipe(duplex).pipe(tcp);
  tcp.on("error", close); duplex.on("error", close);
  tcp.on("close", close); ws.on("close", close);
  ws.on("unexpected-response", (_req, res) => {
    console.error(`relay refused the connection: HTTP ${res.statusCode}`);
    close();
  });
});

server.listen(LOCAL_PORT, "127.0.0.1", () => {
  console.log(`database tunnel ready on 127.0.0.1:${LOCAL_PORT} -> ${NAME}`);
});
