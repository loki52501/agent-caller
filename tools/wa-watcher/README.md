# wa-watcher

Feeds every new message from one WhatsApp chat to your coding agent, one at a time and oldest first. Your agent can post back to the chat with `node send.js "text"`. A restart never loses or repeats a message, and never re-sends a reply.

It links to your WhatsApp account as a linked device, the same way WhatsApp Web does, through [Baileys](https://github.com/WhiskeySockets/Baileys) 7.2.1.

> **Never commit the state folder (`.wa/`).** `.wa/auth/` is a full login to your WhatsApp account. Anyone who has it can read and send as you. The watcher writes a `.gitignore` containing `*` inside the state folder, so git ignores it wherever it lives. This folder's own `.gitignore` covers only `node_modules/` and a state folder placed inside `tools/wa-watcher/`. Add `.wa/` to your repo's root `.gitignore` as well, and check `git status` before you push.

> **Anyone in the watched chat can steer your agent.** Their text is typed into the agent's prompt. Watch only a chat with people you trust, such as your teammate.

## Setup (about 10 minutes)

Needs Node 20 or newer, on macOS, Linux or Windows.

### 1. Install

```sh
cd tools/wa-watcher
npm install
```

### 2. Log in and pick the chat

```sh
node watcher.js list-chats
```

On the first run a QR code appears in the terminal. On your phone open WhatsApp, then **Settings > Linked devices > Link a device**, and scan it. The login is saved in `<state>/auth/`, so later runs skip the QR.

After login the command waits 20 seconds (set `WA_LIST_WAIT_S` to change this) and then prints one line per chat:

```
GROUP  Hackathon team                           120363012345678901@g.us
CHAT   Sam                                      15551234567@s.whatsapp.net
```

All groups are listed. A 1:1 chat is listed only once WhatsApp has sent it during the history sync, or when a message arrives during the wait. If your teammate's 1:1 chat is missing, have them send you a message while the command runs, then run it again.

Copy the id from the last column:

```sh
export WA_CHAT_JID="120363012345678901@g.us"      # bash / zsh
$env:WA_CHAT_JID = "120363012345678901@g.us"      # PowerShell
```

### 3. Choose how messages reach your agent

**`WA_DELIVER=orca`: the agent runs in an Orca terminal pane.** The watcher waits until that pane's agent is idle, then types the message in and presses Enter:

```
[WA Sam 2026-12-13T18:04:05Z] can you push the API branch?
```

You need the agent pane's handle. Ask your agent to print its `ORCA_TERMINAL_HANDLE` environment variable, or run `orca terminal list --json` and take the `handle` of the agent's row (`term_...`).

```sh
export WA_DELIVER=orca
export WA_ORCA_TERMINAL="term_..."    # the AGENT's pane, not the pane the watcher runs in
```

Handles are scoped to the Orca runtime. After Orca restarts, look up the handle again and restart the watcher. Until then deliveries fail and retry, and no message is lost.

**`WA_DELIVER=file` (the default): any other agent.** Each message is appended as one line to `<state>/queue.md`:

```
#12 [WA Sam 2026-12-13T18:04:05Z] can you push the API branch?
```

`#12` is the message's sequence number. It only grows and is never written twice, so the agent remembers the last number it handled and reads the lines after it. To stream new lines:

```sh
tail -n 0 -F .wa/queue.md                                   # macOS / Linux
Get-Content .wa\queue.md -Wait -Tail 0                      # Windows PowerShell
```

In Claude Code, ask the agent to run that command with its Monitor tool. Each new line then arrives as an event.

### 4. Start the watcher

Run it in its own terminal and leave it running:

```sh
node watcher.js run          # or: npm start
```

The first `run` sets the starting point. Earlier chat history is not delivered. Messages that arrive while the watcher is stopped are delivered when it starts again.

### 5. Tell your agent how to reply

Paste this into your agent once (adjust the path):

> Messages from our team WhatsApp chat will arrive as lines like `[WA <name> <time>] <text>`. A literal `\n` in the text is a line break. Lines from `me` are what I typed on my phone. To reply in the chat, run `node tools/wa-watcher/send.js "your reply"`. For long or multi-line replies, pipe the text in with `node tools/wa-watcher/send.js - < reply.txt`. Do not reply to every message, only when it helps.

PowerShell has no `<` redirection. There, use `Get-Content reply.txt -Raw | node tools/wa-watcher/send.js -`.

`send.js` only appends to `<state>/outbox.jsonl`, so it works whether or not the watcher is running. The watcher sends queued replies once it is connected.

## Everyday commands

| Command | What it does |
| --- | --- |
| `node watcher.js run` | The daemon. Ctrl+C stops it at any point without losing state. |
| `node watcher.js list-chats` | Logs in if needed and prints chat ids. Stop the daemon first, since only one process may use the session. |
| `node watcher.js status` | Read-only summary: cursor, undelivered count, outbox states, and replies that were not sent. |
| `node send.js "text"` | Queues a reply to the watched chat. |
| `npm test` | Runs the test suite with a fake WhatsApp source. |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `WA_CHAT_JID` | (required for `run`) | The chat to watch, from `list-chats`. |
| `WA_DELIVER` | `file` | `orca` or `file`. |
| `WA_ORCA_TERMINAL` | (required for `orca`) | Handle of the agent's pane. |
| `WA_STATE_DIR` | `<repo>/.wa` | State folder. The default is two levels above this folder. |
| `WA_MAX_CHARS` | `4000` | Orca mode cuts a longer line and points to the full text in `inbox.jsonl`. |
| `WA_ORCA_SETTLE_MS` | `5000` | Pause after a send so the agent's turn starts before the next idle check. |
| `WA_ORCA_BIN` | `orca` | Path to the orca CLI. |
| `WA_LOG_LEVEL` | `error` | Baileys log level (`warn`, `info`, `debug`). |
| `WA_LIST_WAIT_S` | `20` | How long `list-chats` collects chats after login. |

## Where state lives

Everything is in the state folder (`<repo>/.wa/` by default):

| File | Written by | Contents |
| --- | --- | --- |
| `auth/` | Baileys | The WhatsApp login. Secret. |
| `inbox.jsonl` | watcher | One line per message: `{ seq, wa_id, chat, sender, sender_name, sent_at, seen_at, text, from_me }`. Append-only. The source of truth. |
| `cursor.json` | watcher | `{ last_wa_id, last_sent_at, last_seen_at, delivered_seq }`. Replaced atomically (temp file, then rename). |
| `queue.md` | watcher | File-mode deliveries. |
| `outbox.jsonl` | `send.js` | Reply requests `{ id, text, queued_at }`. Append-only. |
| `outbox.sent.jsonl` | watcher | Send marks per request: `sending`, then `sent`, `failed`, `gave_up` or `unknown`. |
| `watcher.lock` | watcher | PID of the running watcher. A lock whose process is gone is taken over. |

## How it behaves

- **Dedupe.** A message whose `wa_id` is already in `inbox.jsonl` is skipped, whichever path brought it in (a live message, the offline queue after a restart, or a history-sync replay).
- **Catch-up.** While the watcher is down, WhatsApp queues new messages for the linked device and hands them over on reconnect. They go through the same intake. History-sync batches are only taken from `last_sent_at` minus 10 minutes onward, so old chat history is not replayed.
- **Your own messages.** Messages you type on your phone in the watched chat are delivered with sender `me` and `from_me: true`, because they are part of the conversation. Replies the watcher itself sent are recognized by their message id and are not delivered back.
- **Delivery is at-least-once.** `delivered_seq` advances only after a delivery succeeds. A crash between handing a message over and saving the cursor delivers that one message again after restart. File mode skips the repeat because it never writes a seq twice. Orca mode may type it a second time.
- **Replies are sent at most once.** The watcher writes `sending` before it sends and `sent` after. If it dies in between, it cannot know whether WhatsApp got the reply, so it marks it `unknown` and never re-sends it. `node watcher.js status` lists such replies under `not_sent`. Re-send by hand if needed. A send that fails with an error is retried with the same message id, up to 3 attempts.
- **Multi-line and long text.** Delivered lines are always a single line. Newlines become a literal `\n`, tabs become spaces, and other control characters (terminal escape codes included) are removed. In orca mode a line over `WA_MAX_CHARS` is cut with a pointer to its `seq`. The full text is always in `inbox.jsonl`. Replies sent with `send.js` keep their newlines.
- **Non-text messages** are delivered as placeholders such as `[image] caption`, `[audio]` or `[sticker]`. Reactions, edits and protocol messages are skipped.

## Reset

Stop the watcher first.

- **Start delivery from now, keep the login.** Delete everything in the state folder except `auth/`.
- **Log out.** Delete the whole state folder, then remove the device on your phone under **Settings > Linked devices**.
- **Switch to another chat.** Set a new `WA_CHAT_JID`. A reset is optional, since old messages are already delivered.

## Troubleshooting

- **`another wa-watcher (pid N) is using this state dir`.** A watcher is already running. Stop it, or delete `watcher.lock` if that PID is not a watcher.
- **`WhatsApp logged this device out`.** Delete `<state>/auth/` and run `list-chats` to scan a new QR.
- **Orca deliveries keep failing with `terminal_handle_stale`.** Orca restarted. Look up the handle again and restart the watcher.
- **Orca mode never delivers.** The target pane must be running an agent CLI such as Claude Code or Codex. A pane at a plain shell prompt never reports "idle".
