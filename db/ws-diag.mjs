// Diagnostic: can a WebSocket reach the database relay from here?
import WebSocket from "ws";
import { Machine } from "smolmachines";
const conn = { target: "cloud", apiKey: process.env.SMOLMACHINES_API_KEY, baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined };
const m = await Machine.connect("agent-caller-db", conn);
const { wsUrl, httpUrl, headers } = m.endpoint(8080);
console.log("auth header starts:", String(headers.Authorization || headers.authorization || "").slice(0, 28));
const r = await fetch(httpUrl, { headers }).catch((e) => ({ status: "fetch error " + e.message }));
console.log("plain HTTPS GET to the relay:", r.status);
const ws = new WebSocket(wsUrl, { headers });
ws.on("open", () => { console.log("WS OPEN"); ws.close(); });
ws.on("unexpected-response", (_q, res) => { console.log("WS refused: HTTP", res.statusCode); process.exit(0); });
ws.on("error", (e) => { console.log("WS error:", e.message); process.exit(0); });
ws.on("close", () => process.exit(0));
