// Creates a registration invite for one phone number and prints the link to send them.
//   npx tsx --env-file=.env scripts/invite.ts +14155550123
// The link is single use, tied to that phone, and expires in 7 days. Send it privately.
import { createAccounts } from "../accounts/service";

const phone = process.argv[2];
if (!phone) {
  console.error("usage: scripts/invite.ts <phone with country code>");
  process.exit(2);
}
const accounts = createAccounts({ sendSms: async () => {} });
try {
  const { token, phone: p } = await accounts.createInvite(phone, process.env.AGENT_USER || "demo");
  const base = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
  console.log(`invite for ${p.slice(0, 2)}${"•".repeat(p.length - 4)}${p.slice(-2)}:`);
  console.log(`${base}/register?invite=${token}`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await accounts.close();
}
