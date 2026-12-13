// Watches one WhatsApp chat that is open in an Orca browser tab and prints
// each new message from other people as one line on stdout. Run it under a
// monitor so each line reaches the coding agent as an event.
//
// It needs no linked device: it reads the page the human already has open.
// It only sees the chat that is open in that tab, and says so when that
// chat is not the one it was told to watch.
//
//   WA_CHAT_NAME=Caller WA_SELF_NAME=Lokesh node tab-watch.mjs
//
// State (default <repo>/.wa/tab/):
//   inbox.jsonl  { seq, wa_id, chat, sender, sent_at, seen_at, text, from_me }
//   cursor.json  { last_wa_id, last_sent_at, last_seen_at, delivered_seq }
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHAT = process.env.WA_CHAT_NAME || "Caller";
const SELF = process.env.WA_SELF_NAME || "";
const ORCA = process.env.ORCA_CLI_COMMAND || "orca";
const POLL_MS = Number(process.env.WA_POLL_MS || 8000);
const MAX_CHARS = Number(process.env.WA_MAX_CHARS || 4000);
const here = dirname(fileURLToPath(import.meta.url));
const STATE = process.env.WA_TAB_STATE_DIR || join(here, "..", "..", ".wa", "tab");
const INBOX = join(STATE, "inbox.jsonl");
const CURSOR = join(STATE, "cursor.json");

const PAGE_JS = `(()=>{const h=document.querySelector('#main header');const msgs=[...document.querySelectorAll('#main [data-id]')].map(e=>{const c=e.querySelector('[data-pre-plain-text]');const t=e.querySelector('.selectable-text.copyable-text');return {id:e.getAttribute('data-id'),pre:c?c.getAttribute('data-pre-plain-text'):null,text:t?t.innerText:''}}).filter(m=>m.pre);return JSON.stringify({chat:h?h.innerText.split('\\n')[0]:null,msgs})})()`;

function orca(args) {
  return new Promise((resolve, reject) => {
    execFile(ORCA, args, { timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      try {
        const out = JSON.parse(stdout);
        if (!out.ok) return reject(new Error(out.error?.code || "orca error"));
        resolve(out.result);
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function findPage() {
  const { tabs } = await orca(["tab", "list", "--json"]);
  const tab = tabs.find((t) => /web\.whatsapp\.com/.test(t.url));
  if (!tab) throw new Error("no WhatsApp Web tab is open in Orca");
  return tab.browserPageId;
}

// WhatsApp folds long messages behind "Read more". Unfold them first, or the stored text is cut short.
const EXPAND_JS = `(()=>{let n=0;for(const e of document.querySelectorAll('#main [data-id] [role=button], #main [data-id] span')){if(/^read more$/i.test((e.innerText||'').trim())){e.click();n++}}return n})()`;

async function readChat(page) {
  const unfolded = await orca(["eval", "--page", page, "--expression", EXPAND_JS, "--json"]).catch(() => ({ result: 0 }));
  if (Number(unfolded.result) > 0) await new Promise((r) => setTimeout(r, 700));
  const r = await orca(["eval", "--page", page, "--expression", PAGE_JS, "--json"]);
  return JSON.parse(r.result);
}

// "[11:44 am, 13/12/2026] Prajit Rahul Cc: " -> { sent_at, sender }
function parsePre(pre) {
  const m = /^\[([^\]]+)\]\s*(.*?):\s*$/.exec(pre);
  return m ? { sent_at: m[1], sender: m[2] } : { sent_at: "", sender: pre.trim() };
}

function oneLine(text) {
  const flat = text.replace(/\r?\n/g, "\\n").replace(/[\u0000-\u001f\u007f]/g, " ");
  return flat.length > MAX_CHARS ? `${flat.slice(0, MAX_CHARS)} …(cut, full text in inbox.jsonl)` : flat;
}

function loadInbox() {
  if (!existsSync(INBOX)) return [];
  const rows = [];
  for (const line of readFileSync(INBOX, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A torn last line from a crash. The message is still on the page and is taken again.
    }
  }
  return rows;
}

function saveCursor(cursor) {
  writeFileSync(`${CURSOR}.tmp`, JSON.stringify(cursor, null, 2));
  renameSync(`${CURSOR}.tmp`, CURSOR);
}

function emit(row) {
  process.stdout.write(`[WA ${row.sender} ${row.sent_at}] ${oneLine(row.text)}\n`);
}

mkdirSync(STATE, { recursive: true });
writeFileSync(join(STATE, ".gitignore"), "*\n");

const inbox = loadInbox();
const seen = new Set(inbox.map((r) => r.wa_id));
let seq = inbox.reduce((n, r) => Math.max(n, r.seq), 0);
let cursor = existsSync(CURSOR)
  ? JSON.parse(readFileSync(CURSOR, "utf8"))
  : { last_wa_id: null, last_sent_at: null, last_seen_at: null, delivered_seq: 0 };

// Anything recorded but not yet delivered (a crash between the two) goes out first.
for (const row of inbox) {
  if (row.seq > cursor.delivered_seq) {
    if (!row.from_me) emit(row);
    cursor = { ...cursor, delivered_seq: row.seq };
    saveCursor(cursor);
  }
}

const firstRun = inbox.length === 0;
let page = null;
let blind = null;
let failures = 0;

async function poll() {
  page ??= await findPage();
  const { chat, msgs } = await readChat(page);
  if (chat !== CHAT) {
    if (blind !== chat) process.stdout.write(`[WA watcher] BLIND: the tab shows "${chat ?? "no chat"}", not "${CHAT}". Open "${CHAT}" in the WhatsApp tab.\n`);
    blind = chat;
    return;
  }
  if (blind !== null) process.stdout.write(`[WA watcher] watching "${CHAT}" again\n`);
  blind = null;

  const fresh = msgs.filter((m) => !seen.has(m.id));
  // First ever run: the history on screen is old news up to our own last message.
  let quietUntil = -1;
  if (firstRun && seq === 0 && SELF) {
    fresh.forEach((m, i) => {
      if (parsePre(m.pre).sender === SELF) quietUntil = i;
    });
  }
  fresh.forEach((m, i) => {
    const { sent_at, sender } = parsePre(m.pre);
    const row = {
      seq: ++seq,
      wa_id: m.id,
      chat,
      sender,
      sent_at,
      seen_at: new Date().toISOString(),
      text: m.text,
      from_me: Boolean(SELF) && sender === SELF,
    };
    appendFileSync(INBOX, `${JSON.stringify(row)}\n`);
    seen.add(m.id);
    if (!row.from_me && i > quietUntil) emit(row);
    cursor = { last_wa_id: row.wa_id, last_sent_at: row.sent_at, last_seen_at: row.seen_at, delivered_seq: row.seq };
    saveCursor(cursor);
  });
}

for (;;) {
  try {
    await poll();
    if (failures >= 3) process.stdout.write("[WA watcher] reading the tab works again\n");
    failures = 0;
  } catch (e) {
    failures += 1;
    page = null;
    if (failures === 3) process.stdout.write(`[WA watcher] cannot read the WhatsApp tab: ${e.message}\n`);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
