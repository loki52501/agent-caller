# The team database

One Postgres 16 runs on a smol cloud machine named `agent-caller-db`. Both laptops use the same one.

smol cloud does not expose raw TCP. It reaches a machine's ports over HTTPS and WebSocket through an authenticated bridge. So Postgres traffic rides inside a WebSocket: a relay runs beside Postgres in the machine, and `tunnel.mjs` is the laptop end.

## Use it

1. In the repo's `.env`, set `SMOLMACHINES_API_KEY`, `SMOLMACHINES_BASE_URL` and `SMOL_DB_PASSWORD`. Lokesh sends these privately.
2. `cd db && npm install`
3. `npm run tunnel` and leave it running. It prints `database tunnel ready on 127.0.0.1:55433`.
4. Connect to `postgres://postgres:<SMOL_DB_PASSWORD>@127.0.0.1:55433/agent_caller`.

Set `SMOL_DB_LOCAL_PORT` to use another local port.

## Create or repair it (Lokesh)

`npm run provision` creates the machine if it is missing, starts Postgres and the relay, creates the `agent_caller` database and forces a password on every TCP connection. It is safe to run again, and it is the fix after the machine restarts, because Postgres and the relay are started by hand inside it.

## Known limits

- The smol key is an account key. Anyone holding it controls the account's machines.
- Whether the data survives a machine stop is untested. Do not stop or delete the machine today.
