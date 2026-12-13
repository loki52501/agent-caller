// Run the doer on a workspace. Without --approve the gate's confirmer declines, so nothing is paid.
//   npx tsx --env-file=.env scripts/doer.ts --workspace <dir> --instruction-file <file> [--approve | --bench-chat] [--chat-sim | --chat-sim-wrong]
// --bench-chat asks Kai on BayChat before payments RULES.md says need approval, and reports to Kai at the end (bench mode).
// --chat-sim answers a login request like a user would, from env SIM_USER and SIM_PASS (read once, never printed).
// --user <id> runs as that user; --live-identity uses the user's Notte profile and vault (ids from the users table); --no-profile keeps the vault but not the saved cookies.
// --mode live runs without the bench shortcuts: every commit click stays behind the gate (default bench).
// --steps-out <file> writes every recorded step as JSON.
// --chat-sim-wrong answers with a wrong code three times.
// --ask-terminal shows one-tap YES/NO asks (live mode) in this terminal and reads your answer from the keyboard.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { FakeConfirmer, MemoryStore } from "../contracts/fakes";
import { runChore } from "../lib/agent/doer/run";
import { ChatConfirmer, parseAskThresholdCents } from "../lib/trust/confirmers/chat";
import { credentialBroker, setCredentialChannel } from "../lib/trust/credentials";

const { values } = parseArgs({ options: { workspace: { type: "string" }, "instruction-file": { type: "string" }, approve: { type: "boolean", default: false }, "bench-chat": { type: "boolean", default: false }, "chat-sim": { type: "boolean", default: false }, "chat-sim-wrong": { type: "boolean", default: false }, "steps-out": { type: "string" }, user: { type: "string", default: "kai" }, "live-identity": { type: "boolean", default: false }, "no-profile": { type: "boolean", default: false }, mode: { type: "string", default: "bench" }, "ask-terminal": { type: "boolean", default: false } } });
if (!values.workspace || !values["instruction-file"]) {
  console.error("usage: scripts/doer.ts --workspace <dir> --instruction-file <file> [--approve]");
  process.exit(2);
}

if (values["chat-sim"] || values["chat-sim-wrong"]) {
  const wrong = Boolean(values["chat-sim-wrong"]);
  const [simUser, simPass] = [process.env.SIM_USER ?? "", process.env.SIM_PASS ?? ""];
  setCredentialChannel({
    async send(userId, text) {
      console.log(`[chat -> user]\n${text}\n`);
      const code = /LOGIN (\S{4})/.exec(text)?.[1] ?? "";
      const sendCode = wrong ? (code === "AAAA" ? "BBBB" : "AAAA") : code;
      for (let i = 0; i < (wrong ? 3 : 1); i++)
        setTimeout(() => {
          const r = credentialBroker().intercept({ userId, text: `LOGIN ${sendCode}\nuser: ${simUser}\npass: ${simPass}` });
          console.log(`[user -> chat] LOGIN ${wrong ? "<wrong code>" : "<code>"} (user and pass lines not shown)\n[chat -> user] ${r.reply}`);
        }, 200 * (i + 1));
    },
    async deleteMessage() { console.log("[chat] user's reply deleted"); },
  });
}

if (values["ask-terminal"]) {
  const rl = (await import("node:readline")).createInterface({ input: process.stdin });
  setCredentialChannel({
    async send(userId, text) {
      console.log(`\n[agent asks] ${text}`);
      process.stdout.write("> ");
      rl.once("line", (answer) => credentialBroker().intercept({ userId, text: answer }));
    },
    async deleteMessage() {},
  });
}

const store = new MemoryStore();
const confirmer = values["bench-chat"]
  ? new ChatConfirmer({ askThresholdCents: parseAskThresholdCents(readFileSync(`${values.workspace}/RULES.md`, "utf8")) })
  : new FakeConfirmer(values.approve ? { ok: true } : { ok: false, why: "declined" });
if (values["live-identity"]) process.env.DOER_LIVE_IDENTITY = "1";
if (values["no-profile"]) process.env.DOER_NO_PROFILE = "1";
const runId = `doer-${Date.now()}`;
const report = await runChore(
  { runId, userId: values.user!, instruction: readFileSync(values["instruction-file"], "utf8").trim(), workspaceDir: values.workspace, mode: values.mode === "live" ? "live" : "bench" },
  { store, confirmer },
);

const intent = [...store.intents.values()].at(-1);
console.log("\n== PaymentIntent\n" + JSON.stringify(intent, null, 2));
console.log("\n== GateDecision(s)\n" + JSON.stringify(store.decisions, null, 2));
console.log("\n== Report\n" + JSON.stringify(report, null, 2));
const counts: Record<string, number> = {};
for (const s of store.steps) counts[s.persona] = (counts[s.persona] ?? 0) + 1;
console.log("\n== Steps per persona\n" + JSON.stringify(counts));
if (process.env.DOER_TRACE) for (const s of store.steps) console.log(`[${s.persona}/${s.kind}] ${s.tool ?? ""} in=${JSON.stringify(s.input)?.slice(0, 200)} out=${JSON.stringify(s.output)?.slice(0, 300)}`);
if (values["steps-out"]) writeFileSync(values["steps-out"], JSON.stringify(store.steps, null, 1));
if (confirmer instanceof FakeConfirmer) console.log("confirmer calls:", confirmer.calls.length);
process.exit(0);
