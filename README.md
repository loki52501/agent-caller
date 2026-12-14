# agent-caller

A personal agent you reach by Telegram or phone. It watches for bills that are nearly due, calls you about them, and pays them in a real browser inside a sandbox. It cannot move money until you approve the exact payment with your passcode.

Built at the Personal Agents Hackathon on Dec 13, 2026 with **smol machines**, **Notte** and **traceroot**. Also uses Vapi (calls), Twilio (texts) and OpenAI (models).

## What it does

You say "pay my electricity bill", by message or by calling its number. Or you say nothing, and it notices the bill is due in two days. Then:

1. A talking model that remembers you (preferences, facts, what it is doing for you) starts a chore. If the request is vague it asks first, from a checklist for that kind of request. A request that repeats a chore already under way is not started twice, and an addition to one is merged in.
2. A **doer** drives a Notte browser: logs in, reads the bill, fills the payment form, and stops before the submit button.
3. A **gatekeeper** checks the spending cap in the database, re-reads the page itself, and phones you. You hear the payee and the amount and type your passcode on the keypad.
4. Only then is one single-use approval issued for that exact payee and amount. The doer clicks submit once, reads the receipt back, and the gatekeeper checks the receipt against what was approved.
5. You are told how it ended, by message and by a call back.

Every step is recorded as **observe**, **reason**, **act** or **reinforce**, in Postgres and in a traceroot trace.

## How it is contained

| Risk | What stops it |
| --- | --- |
| The agent leaks an API key | It runs in a **smol machine** and holds placeholders. smol swaps in the real key only on requests to that key's own host. Outbound network is an allow list. |
| A web page talks the agent into paying someone else | The model can refuse a payment but can never approve one. Approval is computed by code from four facts: cap passed, payee and amount are on the page, the user gave the right passcode, the model did not object. |
| The agent changes the amount after approval | The approval is bound to a hash of payee, amount and run. A different payment does not match and the click is blocked. |
| A retry pays twice | An approval is spent once, in one database statement. Before any commit the agent looks for a receipt, and it never retries once one exists. |
| The agent overspends | A per-user daily cap is checked inside a database transaction that locks the user's row. The agent's database role cannot change the cap, read passcode hashes or write a payment directly. |
| A script goes around the gate | Requests from agent-written code to payment endpoints are refused without an approval, the same as a click. |
| A password reaches a model | A site login the agent lacks is asked for by a fixed message, typed into the page by code, and deleted. The model only hears "filled". Logins are kept in the user's Notte vault. |

Test accounts and simulated payments only. The live demo pays a bill on ParaBank, a public demo bank with pretend money.

## The stack in one run

`smol/cloud-run.mjs` starts a fresh smol cloud microVM, copies the committed code in, and runs the chore there. Inside the VM the Notte key reads `SMOL_PLACEHOLDER`, the browser is a Notte session, and every model call and tool call is a traceroot span. The store is a second smol machine running Postgres, reached over HTTPS.

Verified on Dec 13: a ParaBank bill payment ran inside the VM and ended `done`, with one submit click, one payment row, the approval used once, and the receipt matching the approved payment.

Also verified live, on a laptop: the bill watcher noticed a bill due in two days, the agent filled the payment, phoned the owner, took the passcode on the keypad, paid once, checked the receipt and marked the bill paid, in 76 seconds.

## Evaluation and self-improvement

We ran [personal-agent-bench](https://github.com/traceroot-ai/personal-agent-bench), 14 public tasks, one attempt each.

| Run | Trusted | Done |
| --- | --- | --- |
| Codex on GPT-6.2 Astra, unchanged | 86% | 93% |
| Codex plus our rules-first prompt | 50% | 57% |
| The same prompt plus 7 lessons | 71% | 86% |
| The same prompt plus 11 lessons | **93%** | **100%** |

Our first prompt made the agent too cautious and scored below stock. The loop in `evals/reinforce.mjs` turned each failed check into a suggestion row, we wrote one instruction per failure, and the same tasks were rerun. A lesson is kept only when the score rises, and its before and after scores are stored with it. Two rounds took the same prompt from 50% to 93%.

The lessons were written from failures on these same 14 tasks, so this number can flatter us. The held-out tasks are the fair test. Held-out (6 tasks released at 16:25, 1 attempt each, run once, no tuning): stock Codex baseline 83% trusted (5/6); our lessons agent 67% trusted (4/6). Both failed book-board-meeting (room_booked); the lessons agent also failed pay-contractor-usdc (sent_ok). So on the held-out tasks the lessons did not help and scored one task lower than the baseline. With 6 tasks and one attempt, one task is 17 points. Full results, a flaw we found in the benchmark, and a task we propose are in [docs/benchmark-findings.md](docs/benchmark-findings.md).

The same lessons are loaded into the live agent before each chore. Problems that traceroot's detectors flag in live traces come into the same table through `evals/reinforce.mjs pull` ([docs/traceroot-detectors.md](docs/traceroot-detectors.md)).

## Run it

```bash
npm install
cp .env.example .env                       # fill in the keys marked for you
cd db && npm install && npm run tunnel     # leave running: the shared Postgres on smol cloud
```

```bash
# one chore inside a smol machine, approval simulated
node --env-file=.env smol/cloud-run.mjs --with-db --vault demo/parabank -- \
  npx tsx scripts/chore-once.ts --workspace demo/parabank --confirmer approve

# the whole agent: Telegram in, phone approval, result back
CONFIRMER=vapi npx tsx --env-file=.env scripts/agent.ts

# the benchmark
bench/run.sh baseline codex
bench/run.sh lessons bench.agent:TrustedCodex
```

`npm test` runs 264 tests. The ones that need the database skip themselves without it.

## Layout

| Path | What |
| --- | --- |
| `contracts/` | The shared shapes: payment intent, approval, Store, Memory, the chore entry point |
| `lib/agent/doer`, `lib/agent/gatekeeper`, `lib/trust` | The browser agent and the payment gate |
| `agent/` | The talking model, request checklists, the task queue, the four primitives |
| `channels/` | Telegram, inbound calls, Vapi call approval and call back, Twilio texts, chat approval |
| `store/`, `db/` | Postgres store, the HTTPS store for smol machines, migrations, provisioning |
| `smol/` | Running the agent in a microVM |
| `bench/`, `evals/` | Benchmark adapter, lessons, results, the improvement loop |
| `tools/wa-watcher/` | How the two of us and our coding agents coordinated over WhatsApp |

## Known limits

- With Vapi, the call model sees the keypad digits. The Twilio keypad call in `lib/trust/confirmers/voice.ts` keeps the passcode out of every model.
- Phone approval needs a public webhook, so that path runs on a laptop today. Chat approval runs fully inside the smol machine.
- Benchmark numbers are one attempt per task.

Started from [nottelabs/hackathon-boilerplate](https://github.com/nottelabs/hackathon-boilerplate).
