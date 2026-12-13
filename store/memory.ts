// Postgres-backed memory for the model that talks with the user.
// One guard sits here, at the write boundary: nothing that looks like a passcode,
// a password or a card number is ever stored, whatever the model asked to remember.
import pg from "pg";
import type { ChatTurn, Memory, MemoryItem } from "../contracts/types";

const SECRET_KEY = /pass(word|code)?|pin\b|cvv|cvc|card.?number|ssn|social.?security|secret|token/i;
const CARD_NUMBER = /\b(?:\d[ -]?){13,19}\b/;
const LOGIN_REPLY = /^\s*LOGIN\b|(^|\n)\s*pass(word)?\s*[:=]/i;

/** True when a memory item must not be stored. */
export function looksSecret(key: string, value: string): boolean {
  return SECRET_KEY.test(key) || CARD_NUMBER.test(value) || /\b(password|passcode|pin)\s*(is|:|=)/i.test(value);
}

export class PgMemory implements Memory {
  private pool: pg.Pool;

  constructor(connectionString = process.env.SMOL_DATABASE_URL_AGENT) {
    if (!connectionString) throw new Error("SMOL_DATABASE_URL_AGENT is not set");
    this.pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 15000 });
  }

  async close() {
    await this.pool.end();
  }

  async recall(userId: string) {
    const r = await this.pool.query("select kind, key, value, updated_at from memories where user_id = $1 order by kind, key", [userId]);
    return r.rows.map((x) => ({ kind: x.kind, key: x.key, value: x.value, updatedAt: x.updated_at.toISOString() }) as MemoryItem);
  }

  async remember(userId: string, item: Omit<MemoryItem, "updatedAt">) {
    if (looksSecret(item.key, item.value)) throw new Error("That looks like a secret, so it was not remembered.");
    await this.pool.query(
      `insert into memories (user_id, kind, key, value) values ($1, $2, $3, $4)
       on conflict (user_id, kind, key) do update set value = excluded.value, updated_at = now()`,
      [userId, item.kind, item.key, item.value],
    );
  }

  async forget(userId: string, kind: MemoryItem["kind"], key: string) {
    await this.pool.query("delete from memories where user_id = $1 and kind = $2 and key = $3", [userId, kind, key]);
  }

  async history(userId: string, limit: number) {
    const r = await this.pool.query("select role, channel, text, at from chat_turns where user_id = $1 order by id desc limit $2", [userId, limit]);
    return r.rows.reverse().map((x) => ({ role: x.role, channel: x.channel, text: x.text, at: x.at.toISOString() }) as ChatTurn);
  }

  /** A login reply or a card number is replaced before it is stored, so the conversation log can never leak one. */
  async appendTurn(userId: string, turn: ChatTurn) {
    const text = LOGIN_REPLY.test(turn.text) || CARD_NUMBER.test(turn.text) ? "[removed: this message held a secret]" : turn.text;
    await this.pool.query("insert into chat_turns (user_id, role, channel, text, at) values ($1, $2, $3, $4, $5)", [
      userId,
      turn.role,
      turn.channel,
      text,
      turn.at,
    ]);
  }
}
