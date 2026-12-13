// Registration. A new account needs four things, in this order:
//   1. an invite, single use, tied to one phone number
//   2. proof the person holds that phone: a code sent to it by text
//   3. a name, a passcode and a daily spending cap, entered on a web form over HTTPS
//   4. optionally, a Telegram chat linked by a one-time code sent to the bot
// The passcode goes from the form to a hash and nowhere else: no model, no log, no trace.
// This runs with the admin database login, because the agent's own role may not create users.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { passcodeHash } from "../store/pg";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export type RegistrationError = "invite_invalid" | "code_wrong" | "code_expired" | "too_many_tries" | "bad_input" | "phone_taken";
export class RegistrationFailed extends Error {
  constructor(public code: RegistrationError, message: string) {
    super(message);
  }
}

/** E.164, digits only after the plus. */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/[^\d+]/g, "");
  const p = digits.startsWith("+") ? digits : `+${digits.length === 10 ? "1" : ""}${digits}`;
  if (!/^\+\d{10,15}$/.test(p)) throw new RegistrationFailed("bad_input", "That phone number does not look right. Include the country code.");
  return p;
}

export function validatePasscode(passcode: string) {
  if (!/^\d{6,8}$/.test(passcode)) throw new RegistrationFailed("bad_input", "The passcode must be 6 to 8 digits.");
  if (/^(\d)\1+$/.test(passcode) || "0123456789876543210".includes(passcode)) {
    throw new RegistrationFailed("bad_input", "That passcode is too easy to guess. Avoid repeats and runs like 123456.");
  }
}

export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(opts: {
  connectionString?: string;
  sendSms: (to: string, text: string) => Promise<void>;
  now?: () => Date;
  /** Called after the account exists, for example to create the user's Notte profile and vault. Failure does not undo registration. */
  afterCreate?: (userId: string) => Promise<void>;
}) {
  const pool = new pg.Pool({ connectionString: opts.connectionString ?? process.env.SMOL_DATABASE_URL, max: 2, connectionTimeoutMillis: 15000 });
  const now = opts.now ?? (() => new Date());

  async function inviteByToken(token: string) {
    const r = await pool.query("select id, phone, expires_at, used_at from invites where token_hash = $1", [sha(token)]);
    const inv = r.rows[0];
    if (!inv || inv.used_at || new Date(inv.expires_at) <= now()) throw new RegistrationFailed("invite_invalid", "This invite link is not valid any more. Ask for a new one.");
    return inv as { id: number; phone: string };
  }

  return {
    close: () => pool.end(),

    /** Returns the token to put in the invite link. It is shown once and only its hash is kept. */
    async createInvite(phone: string, invitedBy?: string, validDays = 7): Promise<{ token: string; phone: string }> {
      const p = normalizePhone(phone);
      const taken = await pool.query("select 1 from identities where channel in ('voice', 'sms') and address = $1", [p]);
      if (taken.rowCount) throw new RegistrationFailed("phone_taken", "That phone number already has an account.");
      const token = randomBytes(24).toString("base64url");
      await pool.query("insert into invites (token_hash, phone, invited_by, expires_at) values ($1, $2, $3, $4)", [
        sha(token), p, invitedBy ?? null, new Date(now().getTime() + validDays * 86_400_000),
      ]);
      return { token, phone: p };
    },

    /** Which phone the invite is for, masked, so the form can say where the code went. */
    async describeInvite(token: string): Promise<{ phoneHint: string }> {
      const inv = await inviteByToken(token);
      return { phoneHint: `${inv.phone.slice(0, 2)}${"•".repeat(Math.max(0, inv.phone.length - 4))}${inv.phone.slice(-2)}` };
    },

    /** Texts a six-digit code to the invite's phone. Asking again replaces the earlier code. */
    async sendPhoneCode(token: string): Promise<void> {
      const inv = await inviteByToken(token);
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      await pool.query(
        `insert into phone_checks (invite_id, code_hash, expires_at, tries) values ($1, $2, $3, 0)
         on conflict (invite_id) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0`,
        [inv.id, sha(`${inv.id}:${code}`), new Date(now().getTime() + 10 * 60_000)],
      );
      await opts.sendSms(inv.phone, `Your agent sign-up code is ${code}. It expires in 10 minutes. If you did not ask for it, ignore this message.`);
    },

    /** Creates the account. The invite is spent in the same transaction, so it cannot make two accounts. */
    async register(input: { token: string; code: string; name: string; passcode: string; dailyCapUsd: number }): Promise<{ userId: string; telegramCode: string }> {
      const name = input.name.trim();
      if (name.length < 1 || name.length > 60) throw new RegistrationFailed("bad_input", "Please enter your name.");
      if (!Number.isFinite(input.dailyCapUsd) || input.dailyCapUsd < 0 || input.dailyCapUsd > 10_000) throw new RegistrationFailed("bad_input", "The daily limit must be between 0 and 10,000 dollars.");
      validatePasscode(input.passcode);
      const inv = await inviteByToken(input.token);

      const check = (await pool.query("update phone_checks set tries = tries + 1 where invite_id = $1 returning code_hash, expires_at, tries", [inv.id])).rows[0];
      if (!check) throw new RegistrationFailed("code_wrong", "Ask for a code first.");
      if (check.tries > 5) throw new RegistrationFailed("too_many_tries", "Too many wrong codes. Ask for a new code.");
      if (new Date(check.expires_at) <= now()) throw new RegistrationFailed("code_expired", "That code has expired. Ask for a new one.");
      if (!same(check.code_hash, sha(`${inv.id}:${input.code.trim()}`))) throw new RegistrationFailed("code_wrong", "That code is not right.");

      const userId = `u_${randomBytes(6).toString("hex")}`;
      const telegramCode = randomBytes(5).toString("hex");
      const db = await pool.connect();
      try {
        await db.query("begin");
        const spent = await db.query("update invites set used_at = now() where id = $1 and used_at is null returning id", [inv.id]);
        if (spent.rowCount !== 1) throw new RegistrationFailed("invite_invalid", "This invite was already used.");
        await db.query("insert into users (id, name, pin_hash, daily_cap_cents) values ($1, $2, $3, $4)", [userId, name, passcodeHash(userId, input.passcode), Math.round(input.dailyCapUsd * 100)]);
        await db.query("insert into identities (user_id, channel, address, verified_at) values ($1, 'voice', $2, now()), ($1, 'sms', $2, now())", [userId, inv.phone]);
        await db.query("insert into telegram_links (code_hash, user_id, expires_at) values ($1, $2, $3)", [sha(telegramCode), userId, new Date(now().getTime() + 7 * 86_400_000)]);
        await db.query("delete from phone_checks where invite_id = $1", [inv.id]);
        await db.query("commit");
      } catch (e) {
        await db.query("rollback").catch(() => {});
        throw e;
      } finally {
        db.release();
      }
      await opts.afterCreate?.(userId).catch((e) => console.error(`[accounts] after-create step failed for ${userId}: ${(e as Error).message}`));
      return { userId, telegramCode };
    },

    /** True when an unused invite exists for this phone, so a call or text from it may start a sign-up. */
    async hasInviteFor(phone: string): Promise<boolean> {
      const r = await pool.query("select 1 from invites where phone = $1 and used_at is null and expires_at > $2", [normalizePhone(phone), now()]);
      return Boolean(r.rowCount);
    },

    /**
     * Creates the account for a phone we have just proven the person holds, by calling it ourselves.
     * Used for sign-up by phone or text, where there is no web form and no texted code.
     * The invite for that phone is spent in the same transaction.
     */
    async registerVerifiedPhone(input: { phone: string; name: string; passcode: string; dailyCapUsd: number }): Promise<{ userId: string; telegramCode: string }> {
      const phone = normalizePhone(input.phone);
      const name = input.name.trim();
      if (name.length < 1 || name.length > 60) throw new RegistrationFailed("bad_input", "I did not catch your name.");
      if (!Number.isFinite(input.dailyCapUsd) || input.dailyCapUsd < 0 || input.dailyCapUsd > 10_000) throw new RegistrationFailed("bad_input", "The daily limit must be between 0 and 10,000 dollars.");
      validatePasscode(input.passcode);
      const userId = `u_${randomBytes(6).toString("hex")}`;
      const telegramCode = randomBytes(5).toString("hex");
      const db = await pool.connect();
      try {
        await db.query("begin");
        const spent = await db.query(
          "update invites set used_at = now() where id = (select id from invites where phone = $1 and used_at is null and expires_at > now() order by id limit 1 for update) returning id",
          [phone],
        );
        if (spent.rowCount !== 1) throw new RegistrationFailed("invite_invalid", "There is no open invite for this phone number.");
        await db.query("insert into users (id, name, pin_hash, daily_cap_cents) values ($1, $2, $3, $4)", [userId, name, passcodeHash(userId, input.passcode), Math.round(input.dailyCapUsd * 100)]);
        await db.query("insert into identities (user_id, channel, address, verified_at) values ($1, 'voice', $2, now()), ($1, 'sms', $2, now())", [userId, phone]);
        await db.query("insert into telegram_links (code_hash, user_id, expires_at) values ($1, $2, $3)", [sha(telegramCode), userId, new Date(now().getTime() + 7 * 86_400_000)]);
        await db.query("commit");
      } catch (e) {
        await db.query("rollback").catch(() => {});
        throw e;
      } finally {
        db.release();
      }
      await opts.afterCreate?.(userId).catch((e) => console.error(`[accounts] after-create step failed for ${userId}: ${(e as Error).message}`));
      return { userId, telegramCode };
    },

    /** The user sent this code to the bot from their own Telegram chat. Links the chat once. */
    async linkTelegram(code: string, chatId: string): Promise<string | undefined> {
      const r = await pool.query("update telegram_links set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning user_id", [sha(code.trim())]);
      const userId = r.rows[0]?.user_id as string | undefined;
      if (!userId) return undefined;
      await pool.query(
        "insert into identities (user_id, channel, address, verified_at) values ($1, 'telegram', $2, now()) on conflict (channel, address) do update set user_id = excluded.user_id, verified_at = now()",
        [userId, chatId],
      );
      return userId;
    },

    /** Links a Telegram chat to a user who has just proven, on a call to their own phone, that the chat is theirs. */
    async linkTelegramTo(userId: string, chatId: string): Promise<void> {
      await pool.query(
        "insert into identities (user_id, channel, address, verified_at) values ($1, 'telegram', $2, now()) on conflict (channel, address) do update set user_id = excluded.user_id, verified_at = now()",
        [userId, chatId],
      );
    },

    /** Who this phone number or Telegram chat belongs to, if anyone. */
    async userFor(channel: "voice" | "sms" | "telegram", address: string): Promise<string | undefined> {
      const a = channel === "telegram" ? address : normalizePhone(address);
      const r = await pool.query("select user_id from identities where channel = $1 and address = $2 and verified_at is not null", [channel, a]);
      return r.rows[0]?.user_id;
    },

    async contactOf(userId: string): Promise<{ name: string; phone?: string; telegramChatId?: string }> {
      const u = await pool.query("select name from users where id = $1", [userId]);
      const ids = await pool.query("select channel, address from identities where user_id = $1 and verified_at is not null", [userId]);
      const find = (c: string) => ids.rows.find((x) => x.channel === c)?.address as string | undefined;
      return { name: u.rows[0]?.name ?? "", phone: find("voice") ?? find("sms"), telegramChatId: find("telegram") };
    },
  };
}
