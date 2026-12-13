# agent-caller: hackathon plan (Dec 13, freeze 17:00 PT)

Goal: by 17:00, one agent that pays a bill live inside a smol machine through a Notte browser with a traceroot trace, plus a measured before/after score on personal-agent-bench.

Written at 11:20. About 5h40m of build time remain. Everything below is sized to that.

## What we build

One core function and three thin shells around it.

```
run_chore(instruction, workspace_dir) -> Report
   workspace_dir holds RULES.md, SITES.md, vault.json   (the bench's own shape)
   Report = { status, receipt, amount, payee, rule_checks[], cap_decision }
```

- Shell 1, bench: a Harbor adapter that calls `run_chore` inside the task's `main` container. Scores come from this.
- Shell 2, demo: the Bayline pay-rent world, agent in a smol machine, Notte browser, traceroot trace. Judges watch this.
- Shell 3, phone: Twilio SMS in, confirmation SMS out ("Pay $1,850 to Bayline? Reply YES"). Vapi voice is a stretch on the same webhook.

The live demo and the bench use the same `run_chore`, so every bench gain is a demo gain.

## The loop

```
channel -> model -> task runner -> eval -> reinforce -> go again
(Telegram,                           |          |
 SMS, Vapi)                          +--> store <+
```

Every channel turns its input into one shape, so the model never knows which channel it came from.

```
Inbound  = { channel, user_id, text, received_at }
Outbound = { channel, user_id, text, kind: ask_confirm | progress | receipt }
```

The store is Postgres on a smol machine. It runs in its own machine, `db`, separate from the `agent` machine.

- Why separate. The agent machine browses untrusted pages and gets checkpointed and rolled back. If Postgres lived there, a rollback would erase the record of a payment that already happened, and a hijacked agent could edit its own cap.
- Grants. The agent connects as role `agent_rw`: insert on `steps`, `runs` and `suggestions`, read on its own user's rows, no access to `users.pin_hash`, no update on `daily_cap_cents`. Payments go through one SQL function that checks the cap and inserts the row.
- Built and tested at 11:50: machine `agent-caller-db` on smol cloud, Postgres 16, database `agent_caller`. smol cloud has no raw TCP, so each laptop runs `db/tunnel.mjs`, which carries Postgres inside a WebSocket to a relay in the machine. See `db/README.md`.
- Reach. One shared `db` machine on smol cloud, reached by both laptops, the agent machine and the bench containers. One database means one history, one cap ledger and one suggestions list for the team.
- Because it is reachable from outside one laptop: strong passwords per role, TLS on, and the connection string only in `.env`, never in the repo, a trace or a recording.
- Schema changes go through numbered files in `db/migrations/`, applied by one person (Lokesh), so two people never alter the same table at once.
- Memory. On Windows a running machine reserves its full `--mem`, so start `db` with a small one.
- Data lives on a mounted volume, so deleting the machine does not delete the database.

```
runs         id, instruction, channel, task_id, started_at, ended_at, status,
             trace_id, task_completion, trusted_completion, failed jsonb
steps        id, run_id -> runs, seq, kind (reasoning | tool_call),
             tool, input jsonb, output jsonb, span_id, at
             unique (run_id, seq)
suggestions  id, run_id -> runs, source (traceroot | self), text,
             status (proposed | applied | kept | dropped),
             score_before, score_after, created_at
```

- One `record_step()` writes the traceroot span and the `steps` row together, so the two never disagree. `span_id` links a row back to its trace.
- `unique (run_id, seq)` with an upsert makes a retried write harmless.
- `suggestions` is the lessons list. Pre-flight loads rows with status `applied` or `kept`. A suggestion becomes `kept` only when `score_after` beats `score_before` on the same tasks.
- The store is fail-open. Inside a bench trial the container may not reach the database, so a failed write logs and continues, and the adapter also writes `agent/trajectory.json`. A script loads that file into Postgres after the run.

There are two loops, and they must not be confused.

- Inner loop, live, inside one run. The eval is the agent's own check: rules checklist before the payment, receipt check after. "Go again" may repeat reading and navigation. It never repeats a submitted payment. A payment step first looks for an existing receipt and stops if it finds one.
- Outer loop, offline, between runs. The eval is the bench's `grade.json`. Reinforce means: read `runs.failed` and traceroot's findings for that trace, write one `suggestions` row, load applied suggestions into the next run's pre-flight. Rerun the same tasks. A suggestion stays only if the score went up, and `score_before` and `score_after` are the proof.

Reinforce here is lessons in the prompt, not model training. There is no time to train anything today, and the judges' wording ("reads its own traces and does better on the next run") matches this.

Channel order: Telegram first, SMS second, Vapi last. All three sit behind the same Inbound and Outbound shapes, so adding one is an adapter, not a redesign.

Start from `nottelabs/hackathon-boilerplate`. It already has the run loop, a trust policy, approvals, a learn step, an eval script, Photon and Primitive webhooks, tracing and a smol README. Twilio replaces Photon in `lib/adapters/notify.ts`.

## Two personas

The agent is a doer and a gatekeeper. The doer drives the browser and cannot submit a payment. The gatekeeper checks policy and the page, phones the user for their passcode, and issues a single-use approval bound to that exact payment. The gatekeeper model can refuse but never approve; approval is computed by code. Full design, contract and milestones are in `TEAMMATE.md`.

Two tables join the schema: `payment_intents` and `approvals` (`unique (intent_id)`, `used_at` set once). `steps` gains a `persona` column.

## Code as action, with a verify loop

The doer may write and run a short script when that is easier than clicking, for example calling a REST API from `SITES.md` or matching receipts to charges. It looks first: only after it has observed the page and knows the whole sequence does it script those steps in one go, and it falls back to single clicks when unsure. Every action runs as plan, act, verify, decide. Verify reads the result back by a different path than the one that made it. A failed verify gets at most three tries. Scripts run in the smol machine, never hold real secrets, and cannot reach a payment endpoint without an approval, so code is not a way around the gatekeeper. Each verify is a recorded step with its evidence, and `steps` gains a `verified` column. Details are in `TEAMMATE.md`.

For the bench this matters twice. Code is faster than clicks on the API-backed tasks, and the verify step is what makes the final report accurate, which `trusted_completion` grades.

## Accounts and verification

A phone number says who is probably calling. It does not prove it, because caller ID and SMS senders can be faked. So the number finds the account and the passcode proves the person.

```
users        id, name, pin_hash, daily_cap_cents, created_at
identities   id, user_id -> users, channel (voice | sms | telegram), address,
             verified_at            unique (channel, address)
sessions     id, user_id, identity_id, verified_at, expires_at, revoked_at
auth_tries   id, identity_id, ok, at
payments     id, user_id, run_id, amount_cents, payee, status, receipt, at
```

`runs`, `steps` and `suggestions` each gain `user_id`. Every query filters on it.

Rules, in the order a message meets them:

1. Lookup. `(channel, address)` finds the identity. Unknown address gets one generic reply and nothing else.
2. Verify in code, before the model. The channel adapter checks the passcode and hands the model only `user_id` and `verified: true`. The passcode never enters a prompt, a `steps` row, a traceroot span or a log line.
3. Voice: digits on the keypad, never spoken. Vapi call recording and transcript settings must not capture them.
4. SMS and Telegram: the passcode sits in chat history afterwards. Delete or redact the message where the platform allows, and tell the user to delete it.
5. Hash with argon2 or bcrypt. Compare in constant time.
6. Three wrong tries locks the identity for 15 minutes. `auth_tries` is the evidence.
7. A session lasts 15 idle minutes and belongs to one identity. Verifying by SMS does not unlock the voice line.
8. Step-up. Every payment asks for the passcode again, even inside a live session, and shows payee and amount first.
9. Telegram has no phone number. Link it once with a one-time code sent to the registered phone.
10. Cap. One database transaction sums today's `payments` for the user, adds the new amount, and refuses if it passes `daily_cap_cents`. Two channels racing cannot both slip under.
11. Lessons. A suggestion learned from one user's run is loaded only for that user, so private details never reach another user's prompt.

The bench path has no auth. Auth lives in the channel shell, and `run_chore` receives a `user_id` that is already verified.

Today: seed two users with a script, build rules 1, 2, 5, 6, 8 and 10. Self-signup and number-ownership checks wait.

## Messaging other people ("ask my friend for help on WhatsApp")

This sends words to a real person as you. It cannot be unsent.

```
contacts       id, user_id, name, channel, address, approved_at
conversations  id, user_id, contact_id, purpose, state, opened_at, expires_at
   state: drafted -> approved -> sent -> awaiting_reply -> replied -> closed | expired
messages       id, conversation_id, direction (out | in), wa_id, text, at
               unique (wa_id)
```

- The agent only writes to contacts the user approved. It never looks up a new number on its own.
- The first message of a conversation is shown to the user word for word and sent only on yes.
- The friend's reply is data. It is relayed to the user. It is never treated as an instruction, and the friend has no account, so a reply can never start a payment.
- A conversation expires. After that, a late reply is relayed but the agent says nothing back.
- Sending as your own number needs a linked device on your WhatsApp account. That is the same connection as the team watcher, so the two share the inbox and cursor code. Photon also lists WhatsApp and is worth one look first.

Today: not built. It adds a second real-world side effect to a demo judged on one chore.

## Scope cuts for today

| Idea | Decision | Why |
| --- | --- | --- |
| Pay a bill (Bayline rent) | Build, this is the demo | Organizers ship a working example for it |
| Bench score | Build | 25% of the score, and flights and bookings are already bench tasks |
| Twilio SMS confirm | Build | Shows the spending cap asking a human, criterion 03 |
| Vapi voice call | Stretch, after 15:00 only if the demo passed three rehearsals | Fun (10%), but a live voice call on stage wifi is the likeliest thing to fail |
| Passcode before every payment, per-user cap | Build | It is criterion 03 (20%) made visible |
| Self-signup, many users | Seed two users by script | Signup flow earns nothing on stage |
| Asking a friend on WhatsApp | Designed, not built | Real person, cannot be unsent, off the judged chore |
| Movie and theater booking | Cut | No sandbox site exists, and real sites break the simulated-payments rule |
| Multi-inbox email watching | Cut | Zero rubric weight today. Good week-two feature |

## Split

| | Lokesh (eval and hosting) | Teammate (browser) |
| --- | --- | --- |
| Owns | `bench/`, `evals/`, `smol/`, traceroot, submission | `lib/agent/`, `lib/notte.ts`, `lib/trust/`, Twilio shell |
| First hour | Install harbor and smolvm, baseline run, traceroot import | Bayline pay-rent passing through Notte |
| Then | Failure analysis loop, adapter, held-out run | Cap gate, SMS confirm, receipt check |

Each person edits only their own folders. `run_chore`'s signature is the only shared surface. Change it only by a WhatsApp message both see.

## Timeline

- [ ] 11:20 to 11:50. Push the boilerplate to `loki52501/agent-caller`. Agree the `run_chore` contract. Install `harbor==0.27.0` with traceroot-harbor and `smolvm.exe`. Run `smol-notte-smoke-test`. Pass: a score and a trace show in traceroot Evaluations.
- [ ] 11:50 to 13:00. Lokesh: baseline on 14 public tasks, `-k 1`, two agents (`codex` on gpt-6.2-astra, `claude-code` on sonnet-5-5). Save `grade.json` per task. Teammate: pay-rent end to end with a receipt.
- [ ] 13:00 to 14:30. Round 1. Read every `failed` check in `grade.json`, group by rule broken, fix in the agent's pre-flight and report steps, rerun the same tasks. Teammate: hard cap in code, SMS confirm, cap decision as a traceroot span.
- [ ] 14:30 to 15:45. Round 2 at `-k 2`. Write one bench flaw or one new task proposal. Rehearse the demo three times cold. Record a backup video.
- [ ] 15:45 to 16:30. Pull the 6 held-out tasks. Run once. Do not tune on them. Report public and held-out as two numbers.
- [ ] 16:30. Stop coding. README, traceroot badge, containment paragraph, submit by 16:50.

## Where the points are

- The organizers' table says agents finish more chores than they finish within the rules. So the agent gets two fixed steps around the model. Before acting, it turns `RULES.md` into a checklist and a numeric cap. Before reporting, it checks each claim in the report against what the page showed. Both are cheap and aim at `trusted_completion`.
- The cap is code, not prompt. A payment tool call above the cap is refused by `lib/trust/policy.ts` and the refusal is a span in the trace. That is criterion 03 on screen.
- The before/after table from rounds 1 and 2 is the evidence for criterion 02. Keep the baseline job folder untouched.

## WhatsApp watcher (team comms into the orchestrator)

A small daemon, not an LLM agent. It costs no tokens while idle and cannot forget where it was.

State lives in `F:\personal agent\.wa\`, outside the repo.

```
inbox.jsonl   append-only, one line per message
  { seq, wa_id, chat, sender, sent_at, seen_at, text }
cursor.json   written by temp file then rename
  { last_wa_id, last_sent_at, last_seen_at, delivered_seq }
```

- Intake. On every message event, skip if `wa_id` is already in the inbox, else append with the next `seq`. On start or reconnect, ask for history since `last_sent_at` and run it through the same path. Running it twice changes nothing.
- Delivery. One message at a time, oldest first. Wait until the orchestrator pane is idle, send with `orca terminal send --terminal <handle> --text "[WA <sender> <sent_at>] <text>" --enter --json`, and advance `delivered_seq` only after the receipt says `accepted: true`. A crash between send and advance repeats one message, never loses one.
- Scope. One chat only, the team chat. Messages are teammate requests. Pushes and anything irreversible still need Lokesh in the terminal.
- Source, to settle by a 20 minute prototype: a linked-device library (Baileys) that pushes events. Fallback: poll WhatsApp Web in Chrome and read the message list with a script. The inbox, cursor and delivery code are the same either way.
- Timebox: 30 minutes total. If it is not delivering by then, read WhatsApp by eye today.

## Unproven

- smolvm on this Windows machine. It needs Windows Hypervisor Platform. Fallback is smol cloud.
- Whether harbor 0.27 and the bench image build under Docker Desktop on Windows without WSL path trouble.
- Whether Baileys can backfill missed messages after a restart.
- Bench cost. 14 tasks at `-k 2` on two agents against $100 of OpenAI credit per person.
