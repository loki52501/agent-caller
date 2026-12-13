// Register a (test) card through Notte payments. The card never touches this process: Notte hosts the page.
//   npx tsx --env-file=.env scripts/register-card.ts <userId> [--live]
// Prints the secure link the user opens to connect their wallet (Stripe Link, test mode by default) and add a card.
// Notte keys the wallet to the API key's account, not to our userId (docs/notte-payments.md). Nothing is stored:
// users has no wallet column, and the wallet id is not needed to pay (GET /payments/connection finds it).
// Lokesh: if per-user wallets are wanted, add users.notte_wallet_id text and write it here.
import { connectWallet, walletStatus } from "../lib/agent/doer/card";

const userId = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!userId) {
  console.error("usage: scripts/register-card.ts <userId> [--live]");
  process.exit(2);
}
const mode = process.argv.includes("--live") ? "live" : "test";
const have = await walletStatus().catch(() => undefined);
const w = have?.status === "awaiting_connection" && have.connection_url ? have : await connectWallet(mode);
console.log(JSON.stringify({ userId, mode, status: w.status, connection_url: w.connection_url ?? null, connection_phrase: w.connection_phrase ?? null }, null, 2));
if (w.status === "connected") console.log("Already connected.");
process.exit(0);
