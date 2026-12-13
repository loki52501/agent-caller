# Notte payments: what is confirmed (checked 2026-12-13, notte-sdk 1.10.35)

Sources: docs index https://docs.notte.cc/llms.txt; Payments API https://docs.notte.cc/docs/llms-full/reference-api-platform.txt ("Payments API" section);
integrations https://docs.notte.cc/docs/llms-full/integrations-payments.txt (Agentcard, Stripe Link, Evervault, VGS); vault placeholders
https://docs.notte.cc/docs/llms-full/stay-signed-in.txt; notte-core 1.10.35 `notte_core/credentials/base.py`, `__init__.py` (card placeholders).

## Can
- Connect a payment wallet: `POST /payments/connect { mode: "test" | "live" }` returns `connection_url` (secure link the user opens) and `connection_phrase`;
  `GET /payments/connection` gives status `not_connected | creating | awaiting_connection | connected | expired | failed`. SDK: `connectPaymentWallet`,
  `getPaymentWalletConnection` (index.d.ts lines 13945-14096, 20078-20092, types 4737-4820). The wallet is Stripe Link (`provider: "link"`); test mode exists.
- Pay in a session: `POST /sessions/{session_id}/payments` with `amount`, `currency`, `merchant_url`, `merchant_name`, `description`, `mode`, `provider`,
  header `idempotency-key` (index.d.ts 4865-4985, 14020-14060; `client.sessions.createPayment` at 23154). Response has `approval_url` (the user approves each
  Link spend), `status` (`awaiting_connection | creating | awaiting_approval | requires_action | approved | provisioning | ready | declined | expired | failed | closed`),
  `vault_id` (the card's vault), `next_action` (3-D Secure, add payment method, re-authorize). `GET /payments/{id}`, `GET /payments` list.
- Card placeholders swapped inside the browser for a session with a vault (like login): `John Doe`, `4242 4242 4242 4242`, `[CardExpirationPlaceholder]`,
  `[CardCVVPlaceholder]` (notte_core 1.10.35 base.py:163-211; "card details are stored once per vault").
- `provider: "agentcard"`: workspace account, no approval step, USD only. Sandbox demo store passed per the Agentcard page.
- Alternatives that keep the card out of our process: secret proxy with Evervault or VGS stand-ins (integrations-payments.txt).

## Cannot / not confirmed
- The wallet is keyed to the Notte API key's account ("the caller's Link wallet"), not to our `userId`. One wallet per account: no per-user wallets confirmed.
- NOT documented: that a payment's `vault_id` is attached to a running session so the card placeholders swap. `fill_card` therefore fails closed when the
  expiry or CVV placeholder is still in the field after the fill. This is the one thing the live run must prove.
- `vaults.creditCardSet` (index.d.ts 7477-7800) takes real digits, so using it would pass the card through our process: not used.
- Placeholder swap does not work for providers that encrypt card data in the page (Adyen, etc.); `@payments` covers Stripe, Braintree, Worldpay (secret proxy host preset).
- Link spend approval is per payment and by the user; approval does not confirm an order, only the merchant's receipt does (our receipt check stays).
- `act()` on a session with a payment card may answer 409; use `execute()` (llms-full.txt, "vault or payment card that act() does not support").
- No SDK `payments` resource on NotteClient: raw REST with `NOTTE_API_KEY` (see `lib/agent/doer/card.ts`).

## Built
- `scripts/register-card.ts <userId>`: connects a test wallet and prints `connection_url`. Stores nothing (no users column; the wallet is per account).
- `fill_card({ fields })` in `lib/agent/doer/tools.ts` + `card.ts`: refuses unless the gate approved this page's proposal; creates the Notte spend request for the
  approved payee and amount (test mode); waits for the user's approval (link goes to `ctx.sendApprovalLink`, never the model); fills placeholders only.
  The commit click is untouched and still behind `checkCommit`.
- `ctx.sendApprovalLink` is not wired in `run.ts` (outside allowed edits scope was not needed; wire to the chat channel). Without it fill_card stops with needs_user.
