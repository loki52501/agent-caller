// Give a user their own Notte identity: a profile, a vault, and with --persona an email and phone of their own.
//   npx tsx --env-file=.env scripts/new-user.ts <userId> [--persona]
// Safe to run again: ids already stored are reused. Ids are not secrets; they are printed.
import { createIdentity, closeIdentityDb, personaContact } from "../lib/notte-identity";

const args = process.argv.slice(2);
const userId = args.find((a) => !a.startsWith("--"));
if (!userId) {
  console.error("usage: scripts/new-user.ts <userId> [--persona]");
  process.exit(2);
}
const id = await createIdentity(userId, { persona: args.includes("--persona") });
console.log(JSON.stringify({ userId, ...id }, null, 2));
if (id.personaId) console.log("persona contact:", JSON.stringify(await personaContact(id.personaId)));
await closeIdentityDb();
process.exit(0);
