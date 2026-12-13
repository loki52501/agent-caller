# Teammate brief: the browser agent and the gatekeeper

Goal: by 15:00 PT, a browser agent that fills in a rent payment and cannot submit it until a second agent, the gatekeeper, has phoned the user and received their passcode on the keypad.

Code freeze is 17:00 PT. Lokesh owns evals, hosting, the database and the submission. You own everything in this file. The full picture is in `PLAN.md`.

This file is the base brief. Every change to your task after 11:35 PT also arrives as a WhatsApp message that says what changed and why, so you never need to re-read this file to find the difference.

## Start here (15 minutes)

1. Clone `https://github.com/loki52501/agent-caller.git`. It is `nottelabs/hackathon-boilerplate` plus our files.
2. `npm install`, copy `.env.example` to `.env`, fill in the keys in "Your keys" below.
3. `npm run doctor` (the boilerplate's `scripts/doctor.ts`). Pass: Notte and the LLM both answer.
4. Set up the WhatsApp watcher from `tools/wa-watcher/README.md` so Lokesh's messages reach your coding agent.
5. Work on branch `browser`. Edit only the folders listed under "Your folders".

## What already exists in the boilerplate

Read these three files before writing anything. Most of the gate is there.

- `lib/trust/policy.ts`. `checkSpend` enforces per-payment and daily limits and a payee allowlist. `pageMismatch` checks that payee and amount are really on the page. `isSensitiveLabel` recognises commit buttons.
- `lib/agent/tools.ts`. A click on a commit button is blocked unless the run holds an approved, unused approval. One approval is one click.
- `lib/trust/approvals.ts`. `requestApproval` and `consumeApproval`. Today the human approves in the web app.

Your job is to split this into two personas and replace the web-app approval with a phone call.

## The two personas

| | Doer | Gatekeeper |
| --- | --- | --- |
| Purpose | Do the chore in the browser | Decide whether money may move |
| Tools | Notte: navigate, observe, fill, click, read | Read-only page snapshot, policy checks, place the call |
| Cannot | Call the user, create an approval, click a commit button without one | Type or click in the browser, see site passwords |
| Model sees | Page content, instruction, `RULES.md` | The payment intent, the original instruction, `RULES.md` |
| Output | A `PaymentIntent`, later a receipt | A `GateDecision` |

The separation is in code, not in prompts. Each persona is built with its own tool list. The doer's tool list has no call tool and no approval tool. The gatekeeper's has no click tool.

## The one rule that makes this safe

**The gatekeeper model can refuse. It can never approve.** Approval is computed by code from four facts, all of which must be true:

1. `checkSpend` passed, using today's spend from the database.
2. `pageMismatch` found the payee and amount on a fresh page snapshot the gatekeeper took itself.
3. The user answered the call and entered the correct passcode on the keypad.
4. The gatekeeper model did not object.

A web page can talk the doer into anything. It cannot produce a keypad passcode, so it cannot produce an approval.

## Flow

```
doer        fills the form up to the review page, stops
doer        emits PaymentIntent { payee, amountCents, pageUrl, evidence }
gate        1 policy      checkSpend(intent, spentToday)         refuse -> end
gate        2 page        own snapshot, pageMismatch()           refuse -> end
gate        3 model       "does this match what the user asked?" objects -> end
gate        4 call        phone the user, say payee and amount, collect passcode
gate        5 decision    all four true -> Approval, bound to this exact intent
doer        clicks submit, the tool consumes the Approval
doer        reads the receipt
gate        6 receipt     receipt payee and amount equal the intent, else flag
```

## Code as action, with a verify loop

The doer gets one more tool, `run_code`. When a step is easier as code than as clicks, the doer writes a short script and runs it. Good uses: calling a REST API listed in `SITES.md`, pulling a table of charges and matching receipts, adding up amounts, checking a date.

**When to use it: look first, then script.** The doer does not run code blind. It observes the page (Notte observe plus a screenshot), and only when it can see the fields and knows the whole sequence does it write one script that does those steps in a row, such as filling five form fields and pressing Next. That replaces five model turns with one. The script drives the same Notte session, so the browser stays in the trace.

- Not sure what the page holds, or the page just changed: go step by step, one click at a time.
- Seen the page and the steps are obvious: one script.
- The script names what it expects to find. If a field is missing, it stops at once and reports what it saw, and the doer goes back to step by step. It does not guess.
- The script ends before any commit button. That click is always a single gated step.
- After the script, take a fresh observation and screenshot and check every field holds what was meant.

Every action, click or code, runs inside the same loop:

```
plan     say what the step should change, and how you will know it did
act      click in Notte, or run_code
verify   read the result back by a different path than the one that made it
         (acted by API -> read the page.  acted by click -> read the API or reload)
decide   verified -> next step
         not verified -> say why, fix, try again.  At most 3 tries, then stop and report.
```

Rules:

- **Code cannot move money.** `run_code` is a doer tool, so it sits behind the same gate as a click. The script's network access goes through a wrapper that refuses any request to a payment, transfer, cancel or dispute endpoint unless the run holds an unused approval for that exact intent. List those endpoints in `lib/trust/policy.ts` next to `isSensitiveLabel`. Without this, a script is a way around the gatekeeper.
- **The script never sees real secrets.** It runs inside the smol machine, which holds placeholders. Site passwords and tokens come from the vault through the wrapper.
- **Verify by reading, never by trusting the return value.** "The API returned 200" is not proof. The proof is the receipt or the changed balance, read afterwards.
- **Retry only what is safe to repeat.** Reading and navigating can repeat. Before repeating anything that commits, look for a receipt. If one exists, the step already worked.
- **Keep the browser in the run.** The rules need Notte in the trace. Use code where it is easier, and use the browser at least to read the final result on screen.
- **Record it.** Each `run_code` call is a `tool_call` step with the script as input and its output as output. Each verify is its own step with `verified: true | false` and the evidence. The judges replay these.
- Limits per script: 30 seconds, no file access outside the workspace, output cut at 4,000 characters.

Add to M2's tests: a script that calls a payment endpoint without an approval is refused. A step whose verify fails three times ends the run with status `failed` and says which check failed.

## Logins the agent does not have: ask the user, never show a model

When a page asks for a username or password that is not in the vault, the doer does not type anything and does not ask the user itself. It returns `needs_credentials` and code takes over. No model sees the username or the password at any point.

Flow:

1. The doer reports `needs_credentials` with the selectors of the fields. It gets no other tool for this.
2. Code reads the host from the browser's address bar, makes a one-time code of four characters, and sends the user this message. No model writes it.

   ```
   bayrent.example is asking me to log in.
   Reply in exactly this format within 5 minutes:

   LOGIN K7Q2
   user: your username
   pass: your password

   I will type it straight into the page. No AI model sees it. Delete your reply afterwards.
   ```

3. The user replies in this format. This is the format to document for users:

   ```
   LOGIN <code>
   user: <username>
   pass: <password>
   ```

   - Line 1 is the word `LOGIN` and the code from the request.
   - Line 2 starts with `user:` and line 3 with `pass:`. Everything after the first colon and one space is the value, kept exactly, including spaces and symbols.
   - Nothing else in the message.

4. The channel adapter checks every inbound message before any model. A message whose first word is `LOGIN` is never passed to a model, logged, stored or traced, even when it is malformed. A malformed one gets the fixed reply "That did not match the format. Please send it again." with nothing echoed back.
5. Code checks the code matches a pending request that has not expired, and that the page's host is still the host named in the request. Then it fills the two fields through Notte by selector and presses the login button.
6. Code deletes the user's message where the channel allows, and wipes the values from memory.
7. The doer is told only `credentials_filled: true` or `false`, and continues.

Rules the code must hold:

- The code is single use and expires after 5 minutes. A wrong or expired code fills nothing.
- Fill only into the host named in the request. If the page moved to another host, refuse. This is what stops a fake page from collecting a password meant for a real site.
- The password goes only into a field of type `password`.
- After the fill, every page read the doer gets has the values of those two fields replaced with dots. Screenshots are safe for the password field, which the browser masks; blank the username field's value in page text too.
- The fill is not a recorded tool call. The step that is recorded says `credentials_filled`, the host and the field names. No values, in `steps`, in traceroot, or in logs.
- Three bad replies cancel the request and the chore ends with status `needs_user`.
- Test accounts only today. Never ask for a real bank or email password.

Add to the tests: a `LOGIN` message never reaches the model or the store. A wrong code fills nothing. A changed host fills nothing. After a fill, the page text the doer sees does not contain the username or the password.

Worth one look: Notte has vaults for credentials. If a vault can hold what the user sent, save it there so the user is asked once.

## Data shapes

These live in `contracts/types.ts`. Lokesh owns that file. Ask on WhatsApp before changing it.

```ts
type PaymentIntent = {
  id: string; runId: string; userId: string;
  payee: string; amountCents: number; currency: "USD";
  pageUrl: string;
  evidence: string;          // the text on the review page that shows payee and amount
  instruction: string;       // what the user originally asked for
  hash: string;              // sha256 of payee|amountCents|currency|runId
  createdAt: string;
};

type GateState =
  | "proposed" | "refused_policy" | "refused_page" | "refused_model"
  | "calling" | "no_answer" | "wrong_passcode" | "locked"
  | "approved" | "submitted" | "receipt_ok" | "receipt_mismatch" | "expired";

type GateDecision = {
  intentId: string; state: GateState; reasons: string[];
  approval?: Approval;
};

type Approval = {
  id: string; intentId: string; intentHash: string;
  method: "voice_passcode";
  approvedAt: string; expiresAt: string;   // 5 minutes
  usedAt?: string;                         // set once, on the commit click
};

interface Confirmer {                       // how the gate reaches the human
  confirm(intent: PaymentIntent): Promise<
    { ok: true } | { ok: false; why: "no_answer" | "wrong_passcode" | "locked" | "declined" }>;
}
```

Rules the code must hold:

- An approval is valid only for the intent whose `hash` it carries. If the doer changes the amount after approval, the hash differs and the click is blocked.
- An approval is single use. Setting `usedAt` and checking it happen in one database statement, so a retried click cannot spend it twice.
- An approval expires after 5 minutes.
- Before any commit click, look for an existing receipt for this run. If one exists, stop. A retry must never pay twice.

## The phone call

Use Twilio Programmable Voice for the verification call, not Vapi. The passcode must never reach a model, a transcript or a trace, and a plain `<Gather>` keeps it in our code. Vapi stays as the conversational front door if there is time.

- Outbound call to the user's registered number from our Twilio number.
- What the voice says is built from a template and the intent fields: "This is your agent. I am about to pay one thousand eight hundred fifty dollars to Bayline Property. Enter your passcode to approve, or hang up to cancel." No model writes this sentence, so a web page cannot change what the user hears.
- `<Gather>` collects the digits and posts them to our webhook. The webhook checks the hash, counts the try, and returns only pass or fail to the gatekeeper.
- Three wrong tries locks that number for 15 minutes.
- No answer within 30 seconds is a refusal, not a retry loop.
- Do not log the `Digits` field. Do not put it in a traceroot span. Turn call recording off.
- Twilio needs a public URL for the webhook. Use a tunnel and put it in `PUBLIC_BASE_URL`.

Unverified by us: exact `<Gather>` parameters and how Vapi handles keypad input. Check Twilio's docs in the first ten minutes of milestone 3.

## Three confirmers, one interface

| Confirmer | Used in | Behaviour |
| --- | --- | --- |
| `FakeConfirmer` | Tests, and until the call works | Returns whatever the test tells it |
| `VoiceConfirmer` | Live demo | The Twilio call above |
| `ChatConfirmer` | Benchmark runs | Asks Kai on the bench's chat app, only when `RULES.md` requires approval |

The benchmark has no phone. In bench mode the gate still runs steps 1, 2, 3 and 6. Lokesh wires `ChatConfirmer` with you at 15:00.

## How your code meets Lokesh's

You code against interfaces in `contracts/`. Lokesh supplies the real implementations. Until his land, use the fakes in `contracts/fakes.ts`. You never import from his folders and he never imports from yours.

```ts
interface Store {                    // Lokesh: Postgres plus traceroot
  recordStep(s: { runId: string; kind: "reasoning" | "tool_call"; persona: "doer" | "gatekeeper";
                  tool?: string; input?: unknown; output?: unknown }): Promise<void>;
  spentTodayCents(userId: string): Promise<number>;
  saveIntent(i: PaymentIntent): Promise<void>;
  saveDecision(d: GateDecision): Promise<void>;
  consumeApproval(approvalId: string, intentHash: string): Promise<boolean>;   // true once only
  findReceipt(runId: string): Promise<{ receiptId: string } | null>;
  checkPasscode(userId: string, digits: string): Promise<"ok" | "wrong" | "locked">;
  lessonsFor(userId: string): Promise<string[]>;      // loaded into the doer's pre-flight
}

// The single entry point Lokesh calls from the bench adapter, the demo and the channels.
runChore(req: { runId: string; userId: string; instruction: string;
                workspaceDir: string; mode: "live" | "bench" },
         deps: { store: Store; confirmer: Confirmer }): Promise<Report>;
```

Call `store.recordStep` for every tool call and every reasoning step of both personas, with the `persona` field set. That is what makes both agents visible in the trace the judges replay.

## Your folders

```
lib/agent/doer/         the browser persona
lib/agent/gatekeeper/   the gate persona and the decision function
lib/trust/              policy, approvals, confirmers
lib/channels/voice/     Twilio call and webhook
app/api/voice/          webhook routes
tests/gate/             your tests
```

Do not edit `contracts/`, `bench/`, `evals/`, `db/`, `smol/`. If you need a change there, send it on WhatsApp.

## Milestones

Each one ends in something you can show. Message Lokesh on WhatsApp when one passes.

- [ ] **M1, by 12:30. Doer reaches the review page.** Run the Bayline pay-rent chore through Notte and stop before submit. Pass: it prints a `PaymentIntent` whose payee and amount match the scenario, and no payment was made.
- [ ] **M2, by 13:15. The gate holds, with `FakeConfirmer`.** Pass, as tests: a commit click with no approval is blocked. An approval for a different amount is blocked. A reused approval is blocked. An expired approval is blocked. An amount over the cap is refused before any call. A run that already has a receipt does not click again.
- [ ] **M3, by 14:15. The real call.** Pass, on a real phone: correct passcode approves. Three wrong passcodes lock. No answer refuses. The digits appear in no log and no trace.
- [ ] **M4, by 15:00. End to end, live.** Instruction in, call, passcode, payment, receipt checked against the intent. Pass: Lokesh runs it from `runChore` on his machine and sees both personas in the traceroot trace.
- [ ] **M5, by 15:45. Three cold rehearsals** and `ChatConfirmer` for the bench.

If M3 slips past 14:30, ship `FakeConfirmer` replaced by an SMS reply code and tell Lokesh. A working gate with a weaker channel beats a broken call on stage.

## Merging

- Lokesh merges `browser` into `main` at 13:00, 14:30 and 15:45. Push before each.
- Small commits, your folders only. With no shared files there is nothing to conflict.
- Never commit `.env` or `.wa/`.

## Your keys

Put these in `.env`. Names match `.env.example`.

| Key | For | Where to get it |
| --- | --- | --- |
| `NOTTE_API_KEY` | The doer's browser | console.notte.cc, API keys. Use code `YC-HACK` |
| `OPENAI_API_KEY` | Both personas' model | Your own OpenAI credit link from BuilderBase. Never share it |
| `TWILIO_ACCOUNT_SID` | The verification call | Lokesh sends it privately. Not in the group chat |
| `TWILIO_AUTH_TOKEN` | The verification call | Same |
| `TWILIO_PHONE_NUMBER` | Caller ID for the call | Same |
| `PUBLIC_BASE_URL` | Twilio webhook target | Your tunnel URL |
| `DEMO_USER_PHONE` | The phone that rings in testing | Your own number |
| `TRACEROOT_API_KEY` | So your runs show in our traceroot project | Lokesh sends it privately |
| `SMOLMACHINES_API_KEY`, `SMOLMACHINES_BASE_URL`, `SMOL_DB_PASSWORD` | Only from M4, when you switch off the fakes. They open the tunnel to the shared database | Lokesh sends them privately. Then `cd db && npm install && npm run tunnel`, see `db/README.md` |
| `SMOL_DATABASE_URL` | The connection string, valid while the tunnel runs | `postgres://postgres:<SMOL_DB_PASSWORD>@127.0.0.1:55433/agent_caller` |
| `MAX_PER_PAYMENT_USD`, `MAX_DAILY_USD`, `ALLOWED_PAYEES`, `APPROVAL_TIMEOUT_SEC` | The cap. Not secrets | Already in `.env.example` |

Optional, only if you build the Vapi front door after M5: `VAPI_API_KEY`, `VAPI_PHONE_NUMBER_ID`, `VAPI_ASSISTANT_ID`.

The WhatsApp watcher needs no API key. It logs in with a QR code and keeps its login in `.wa/`. That folder is full access to your WhatsApp account. Never commit it and never send it to anyone.
