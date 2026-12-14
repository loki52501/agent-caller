# Architecture

Written 2026-12-14. It describes the code on the `post-freeze` branch, which is 22 commits ahead of `main`.
`main` is the version submitted to the hackathon at 17:00 on 2026-12-13 and is locked.

## What it is

A personal agent you reach by Telegram, phone call or text. You ask for a chore ("pay my electricity bill",
"book the cheapest flight to Delhi"). It does the chore in a real browser. Anything that costs money or cannot be
undone stops at a gate, and goes through only after you approve that exact payment with your passcode.

## The shape: CATS

Every request passes through four layers, in this order.

```mermaid
flowchart LR
  subgraph C[Channel]
    TG[Telegram]
    PH[Phone call]
    SMS[Text message]
  end
  subgraph A[AI]
    TALK[Talking agent<br/>Claude Opus 5.5]
    DOER[Browser agent<br/>Claude Opus 5.5]
    HELP[Helper agents<br/>Claude Sonnet 5.5]
    GATE[Gatekeeper]
  end
  subgraph T[Tools]
    BR[Notte browser]
    WS[Web search]
    PAY[Notte payments]
  end
  subgraph S[Store]
    PG[(Postgres)]
    VAULT[Notte vault and profile]
    TR[traceroot traces]
  end
  C -->|intercepts first| TALK
  TALK -->|start_chore| Q[Task queue]
  Q --> DOER
  DOER --> BR
  DOER --> WS
  DOER -->|run_helpers| HELP
  DOER -->|propose_payment| GATE
  GATE -->|ask for passcode| C
  GATE -->|approved| PAY
  DOER -->|report| TALK
  TALK -->|reply on the same channel| C
  A --- S
  T --- S
```

| Layer | What lives there | Main files |
|---|---|---|
| **Channel** | How a person reaches the agent and how it answers. | `channels/telegram.ts`, `channels/vapi-inbound.ts`, `channels/vapi-confirm.ts`, `channels/vapi-signup.ts`, `channels/sms.ts`, `channels/sms-inbound.ts`, `channels/chat-confirm.ts`, `channels/user-channel.ts` |
| **AI** | The models and the loops they run in. | `agent/converse.ts`, `lib/agent/doer/run.ts`, `lib/agent/doer/helpers.ts`, `lib/agent/gatekeeper/*`, `agent/toolsmith.ts` |
| **Tools** | What the models can do. Every tool is one of four primitives. | `lib/agent/doer/tools.ts`, `lib/agent/doer/composed.ts`, `lib/agent/doer/seats.ts`, `lib/agent/doer/card.ts`, `lib/agent/doer/web-search.ts` |
| **Store** | What is remembered and recorded. | `store/pg.ts`, `store/memory.ts`, `store/http.ts`, `lib/notte-identity.ts`, `lib/tracing.ts` |

One process ties them together: `scripts/agent.ts`.

## The loop

There are two loops, one inside the other. Neither ends until the request is finished or it needs you.

### Outer loop: the talking agent (orchestrator)

`agent/converse.ts`, driven by `scripts/agent.ts`.

1. A message arrives on a channel. **Intercepts run first**, in code, before any model: a `LOGIN` reply, a `CARD`
   reply, an `APPROVE` reply, an answer to a form. Secrets never reach a model or the conversation log.
2. The talking agent reads your memory, the recent conversation and what is running, then acts with its tools:
   `prepare_request`, `start_chore`, `add_to_chore`, `stop_chore`, `status`, `past_chores`, `run_helpers`,
   `link_site`, `link_payment`, `send_screenshot`, `answer_question`, `remember`, `forget`.
3. `start_chore` puts the chore on your **task queue** (`agent/task-queue.ts`). One chore runs at a time per user.
   A request that repeats one already under way is not started. Every chore instruction ends with a
   **"Done when:"** line that names the one state that ends it.
4. When the chore ends, its report comes back to the talking agent **as an event**. It decides the next step:
   tell you the result, start the chore again another way, or ask you for the one thing that is missing.
   One automatic retry per request, enforced in code. A run that pressed pay without a verified receipt is
   never retried by the agent.
5. The reply goes out **on the channel you used**. A chore started in Telegram reports, asks and takes its
   approval in Telegram and never rings you. One started on a call calls you back, with a copy in the chat.

### Inner loop: the browser agent (doer)

`lib/agent/doer/run.ts`. One chore, one Notte browser session, one traceroot trace.

Each step is one of four primitives (`agent/primitives.ts`), stamped on every recorded step:

| Primitive | Meaning | Tools |
|---|---|---|
| **observe** | Look without changing anything. | `observe`, `find_pages`, `find_seats`, `compare_showtime_seats`, `web_search`, `wait_for`, `run_helpers`, `persona_inbox` |
| **reason** | Decide. | the model's own turn, `reason` (checkpoint), the gatekeeper's checks, the click judge |
| **act** | Change something. | `goto`, `click`, `fill`, `select`, `scroll`, `press`, `back`, `click_at`, `pick_date`, `act` (a sequence), `login`, `needs_credentials`, `ask_user`, `ask_to_commit`, `propose_payment`, `fill_card`, `hand_off_card`, `solve_captcha`, `send_screenshot`, `record_receipt`, `finish` |
| **reinforce** | Check that an action worked. | `reinforce`, the `expect` on each `act` step, the closing `observe` of a composed tool, receipt verification |

Limits on a live chore, all enforced in code: 40 tool calls, 1 attempt, 5 different websites, 3 web searches.
`finish` ends the chore. If the browser agent tries to give up with nothing proposed, it is sent back once to try
another route.

**Helpers** (`lib/agent/doer/helpers.ts`): the browser agent or the talking agent can hand out up to four look-ups
to helper agents. Each helper is its own model loop with its own browser. Helpers only look: they have no
payment, login or card tools, and their clicks go through the same guard.

**Composed tools** (`lib/agent/doer/composed.ts`, `tools/composed/*.json`): a tool can be a recipe, a short list of
calls to existing tools. A recipe that acts must end by observing. The **toolsmith** (`agent/toolsmith.ts`) is a
separate agent that reads the codebase and writes new recipes. It writes data, not code, so a recipe cannot get
past the gate.

## The gate

Nothing that moves money or cannot be undone happens on the browser agent's say-so. This is the part to read
before changing anything.

### Paying

```mermaid
sequenceDiagram
  participant D as Browser agent
  participant G as Gatekeeper (code)
  participant M as Auditor model
  participant U as You
  participant B as Browser
  D->>G: propose_payment(payee, amount, evidence)
  G->>G: policy: caps, allowed payees
  G->>B: read the page itself
  G->>G: payee and amount really on the page?
  G->>M: does this match the instruction and rules?
  M-->>G: may object, can never approve
  G->>U: approve $X to Y? (passcode)
  U-->>G: passcode
  G-->>D: approved (single use, bound to payee + amount, 5 minutes)
  D->>G: click the pay button
  G->>B: read the page again, now
  G->>G: same payee, same amount, same form?
  G-->>D: allowed once
  D->>B: click
  D->>G: record_receipt(confirmation)
  G->>B: confirmation and amount on the page?
```

Files: `lib/agent/gatekeeper/decide.ts` (the four checks), `lib/agent/gatekeeper/objector.ts` (the auditor model),
`lib/agent/gatekeeper/snapshot.ts` (the gatekeeper's own page read), `lib/agent/doer/commit-gate.ts` and
`lib/trust/commit.ts` (the re-check at the click), `lib/trust/policy.ts` (caps), and in the database
`consume_approval`, `record_payment` and `check_passcode` (`db/migrations/001_init.sql`).

Rules the code holds:

- **A model can refuse, never approve.** Approval is: caps pass, page check passes, the auditor does not object,
  and you enter your passcode.
- **An approval is for one payee and one amount, once.** At the click the page is read again. If the payee,
  amount or form changed, the click is blocked and the approval is not spent.
- **Every way of activating a control goes through the same guard:** a click, Enter or Space, a click on a
  point. The label is read from the page at that moment.
- **Passcode approval follows the channel.** On a call: the keypad, on a separate call. In Telegram: reply
  `APPROVE` and the passcode, which code takes and deletes before any model sees it.
- **Three wrong passcodes lock approvals for 15 minutes** (in the database).
- **A run that pressed pay and could not verify a receipt** reports "this payment may already have gone
  through" and cannot be restarted by the agent.

### Clicks that commit without money

Booking a free table, registering, sending a message. The browser agent calls `ask_to_commit`; you answer yes or
no; the yes is bound to that button on that page and spent by one click.

### Clicks that only move forward

"Book" on a fare-search site, "Subscribe" on a pricing page that opens a checkout. A word list flags them. Before
any payment is proposed, a separate model (`lib/agent/gatekeeper/click-judge.ts`) says whether the click finalizes
something or only moves forward. Code keeps these away from that model entirely:

- a label that names money (pay, buy, purchase, place order, transfer, donate);
- a page with card fields or a payment provider's frame;
- a page that names a stored way to pay ("billed to Visa ending 4242");
- any click once a payment has been proposed in the run.

## Secrets

| Secret | How it gets in | Where it is kept | Who can read it |
|---|---|---|---|
| Passcode | Phone keypad, or `APPROVE <code>` in Telegram | Hashed in Postgres | The database function only. The agent's database role cannot read the hash. |
| Site login | A `LOGIN` form in Telegram, or typed by you in a live browser | Your Notte vault and browser profile | Notte types it into the page. No model sees it; page reads show dots. |
| Card | Notte's Link page (the default), a `CARD` form in Telegram, or typed by you in a live browser at checkout | Your Link wallet or your Notte vault | Notte fills it from placeholders into card fields only. Never stored in Postgres. |
| API keys | `.env` | The host | Inside a smol microVM each key is a placeholder; smol swaps in the real one only on requests to that key's own host. |

Any message that looks like a login or a card and was not asked for is deleted and not kept.

## Channels

| Channel | In | Out | Notes |
|---|---|---|---|
| **Telegram** | Long poll. Each user's turn runs off the poll loop, so one slow turn does not hold up another user's `APPROVE`. | Messages (formatted), pictures, forms, links. | The only channel that can carry a picture or a link. |
| **Phone** | Vapi calls a webhook on port 8791; the same talking agent answers with the same tools. | A call back you can answer. The approval call takes the passcode on the keypad. | Voice model: Claude Sonnet 5.5, the newest Claude Vapi offers. |
| **Text** | Twilio webhook. | Off by default. | US carriers block this number's texts (Twilio error 30034, not registered for business texting). `SMS_OUTBOUND=on` turns them back on. |

New people register by web form, by phone call, or from an unknown Telegram chat with a code read out on a call
(`accounts/service.ts`). Each user gets their own Notte profile and vault.

## Store

Postgres 16 on a smol cloud machine (`agent-caller-db`). A laptop reaches it through a WebSocket tunnel
(`db/tunnel.mjs`, port 55433). Code inside a smol machine reaches it over HTTPS (`store/http.ts`,
`store/rpc-server.ts`).

| Table | Holds |
|---|---|
| `users`, `identities`, `sessions` | Accounts, the channels each user is known by, Notte profile and vault ids, daily cap. |
| `runs`, `steps` | Every chore and every step of it, with its primitive. This is what the console shows. |
| `payment_intents`, `approvals`, `payments` | What was proposed, what was approved, what was paid, with receipts. |
| `bills` | Bills that are coming due. The watcher starts a chore for each. |
| `chat_turns`, `memories` | The conversation and what the agent remembers about you. Secrets are blanked before they are stored. |
| `suggestions` | Lessons from failed runs (`evals/reinforce.mjs`). |
| `settings` | Which model each role uses, changeable while the agent runs. |

Every chore is also one traceroot trace: a span per model call and per tool call (`lib/tracing.ts`).

## What runs

| Process | Command | Port |
|---|---|---|
| Database tunnel | `cd db && npm run tunnel` | 55433 |
| Agent | `CONFIRMER=vapi npx tsx --env-file=.env scripts/agent.ts` | 8791 (phone and text webhooks) |
| Webhook tunnel | `cloudflared tunnel --url http://localhost:8791` | public; its address goes in `PUBLIC_BASE_URL` |
| Console | `npx next dev --port 3100` | 3100, at `/console` |

When the webhook tunnel's address changes: update `PUBLIC_BASE_URL`, restart the agent, then run
`scripts/vapi-inbound.ts on` and `scripts/sms-inbound.ts on`.

The console (`app/console`) shows each running chore live, with the agent's browser beside its tool calls, plus
traces, models, tools, channels and the store.

A single chore can also run inside a fresh smol cloud microVM (`smol/cloud-run.mjs`). The always-on agent can run
on a smol machine too (`smol/host.mjs`), but only with Telegram: smol exposes a machine's ports through an
authenticated bridge, so phone and text webhooks cannot reach it.

## Known limits

- **Card payment on a real seller has not completed end to end.** The pieces are proven separately: a card in a
  Notte vault was filled into Notte's test checkout and the test order was placed. A real charge through the
  Link wallet has not been run.
- **Checkouts inside a payment provider's frame** (Paddle, Stripe Elements) cannot be read or filled by the
  agent. It falls back to a live-browser link where you type the card.
- **The click judge reads the first 3,500 characters of a page.** Pages with card fields or a stored way to pay
  never reach it, but a long page with neither relies on that excerpt.
- **Dates:** the browser agent is told today's date in Pacific time for every user.
- **The Link wallet is one per Notte account**, so only one user can pay through it. Everyone else uses a card
  saved in their own vault or types it at checkout.
- **Benchmark:** on the six held-out tasks the lessons agent scored 4 of 6 trusted, one lower than stock Codex
  (5 of 6). See `docs/benchmark-findings.md`.
- **Tests:** 340 pass. 13 more need the live database and are skipped when the tunnel is down.
