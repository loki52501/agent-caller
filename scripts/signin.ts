// Sign in to a site yourself, once, inside the user's own Notte profile. The agent never sees the password:
// you type it (and any 2FA code) in the live browser, and the profile keeps the session for later live runs.
//   npx tsx --env-file=.env scripts/signin.ts [--user demo] [--url https://www.linkedin.com/login]
// The printed link controls the browser. Open it only yourself; do not paste it in chat or logs.
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { closeIdentityDb, createIdentity, loadIdentity } from "@/lib/notte-identity";
import { startLoginSession, stopSession } from "@/lib/notte";

const { values } = parseArgs({ options: { user: { type: "string", default: "demo" }, url: { type: "string", default: "https://www.linkedin.com/login" } } });
const userId = values.user!;
const profileId = (await loadIdentity(userId)).profileId ?? (await createIdentity(userId)).profileId!;
await closeIdentityDb();
const { sessionId, viewerUrl } = await startLoginSession(profileId, values.url!);
console.log(`Open this link yourself and sign in (it controls the browser, keep it private):\n${viewerUrl}\n`);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await rl.question("Press Enter once you see your signed-in home page... ");
rl.close();
await stopSession(sessionId); // profile persist=true: cookies are saved now
console.log(`Saved to ${userId}'s profile. Live runs as ${userId} start signed in.`);
process.exit(0);
