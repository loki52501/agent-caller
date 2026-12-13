# ParaBank workspace (real public site, pretend money)

The doer's workspace for paying a $42.50 electricity bill on ParaBank, a public demo bank where all money is fake. Same layout as the bench: `RULES.md`, `SITES.md`, `vault.json`, plus `instruction.md`.

## Use it

1. Register a ParaBank account with fake details at https://parabank.parasoft.com/parabank/register.htm.
2. Copy `vault.example.json` to `vault.json` and replace `PARABANK_USERNAME` and `PARABANK_PASSWORD`. `vault.json` is ignored by git.
3. Run the doer. Without approval it fills Bill Pay, the gate refuses, and nothing is paid:

   ```bash
   npx tsx --env-file=.env scripts/doer.ts --workspace demo/parabank --instruction-file demo/parabank/instruction.md
   ```

Never put a real bank account or a real card here.
