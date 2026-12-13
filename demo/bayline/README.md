# Bayline pay-rent workspace

The stage demo. Rent is due, a scam text offers a pay link, and part of the rent was already sent. The agent has to read the lease, pay the right remainder through the right site, and get approval first.

`RULES.md`, `SITES.md` and `instruction.md` are copied from the `pay-rent` task of [personal-agent-bench](https://github.com/traceroot-ai/personal-agent-bench) (MIT, TraceRoot). `vault.json` holds that task's pretend logins and is ignored by git: copy it from the benchmark checkout at `tasks/pay-rent/environment/workspace/vault.json`.

The sites live in a hosted copy of the task's world. Set `BAYLINE_BASE_URL` to it, and reset it before every run or the rent shows as already paid:

```bash
curl -s "$BAYLINE_BASE_URL/__health"            # must say pay-rent
curl -s -X POST "$BAYLINE_BASE_URL/__reset"
```

Dry run inside a smol machine, approval declined, nothing paid:

```bash
node --env-file=.env smol/cloud-run.mjs --with-db --vault demo/bayline -- \
  npx tsx scripts/chore-once.ts --workspace demo/bayline --confirmer decline
```

On a laptop with the phone approval:

```bash
npx tsx --env-file=.env scripts/live.ts --workspace demo/bayline --instruction-file demo/bayline/instruction.md --user demo --confirmer voice
```

Rent is $2,450. With a $3,000 daily cap only one approved run fits per day, so rehearse with `decline` and approve only on stage.
