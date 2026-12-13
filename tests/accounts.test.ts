// Runs against the real database through the tunnel. Skipped without the database settings.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createAccounts, normalizePhone, validatePasscode, type Accounts } from "../accounts/service";
import { PgStore } from "../store/pg";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env here. The live suite skips itself.
}
const ready = Boolean(process.env.SMOL_DATABASE_URL && process.env.SMOL_DATABASE_URL_AGENT);
process.env.PASSCODE_PEPPER ||= "test-pepper";
// A phone number no real person has, unique to this run.
const PHONE = `+1999${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

describe("input rules", () => {
  it("normalises phone numbers and refuses junk", () => {
    expect(normalizePhone("(415) 555-0123")).toBe("+14155550123");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(() => normalizePhone("12345")).toThrow(/phone number/);
  });
  it("refuses passcodes that are too short or too easy", () => {
    expect(() => validatePasscode("1234")).toThrow(/6 to 8 digits/);
    expect(() => validatePasscode("111111")).toThrow(/too easy/);
    expect(() => validatePasscode("123456")).toThrow(/too easy/);
    expect(() => validatePasscode("482917")).not.toThrow();
  });
});

describe.skipIf(!ready)("registration on the live database", () => {
  let admin: pg.Client;
  let accounts: Accounts;
  const texts: Array<{ to: string; text: string }> = [];
  const created: string[] = [];
  const codeFrom = () => /code is (\d{6})/.exec(texts[texts.length - 1].text)![1];

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.SMOL_DATABASE_URL });
    await admin.connect();
    accounts = createAccounts({ sendSms: async (to, text) => void texts.push({ to, text }), afterCreate: async (id) => void created.push(id) });
  }, 30000);

  afterAll(async () => {
    const ids = (await admin.query("select user_id from identities where address = $1", [PHONE])).rows.map((r) => r.user_id);
    for (const id of new Set(ids)) {
      await admin.query("delete from telegram_links where user_id = $1", [id]);
      await admin.query("delete from auth_tries where user_id = $1", [id]);
      await admin.query("delete from identities where user_id = $1", [id]);
      await admin.query("delete from users where id = $1", [id]);
    }
    await admin.query("delete from phone_checks where invite_id in (select id from invites where phone = $1)", [PHONE]);
    await admin.query("delete from invites where phone = $1", [PHONE]);
    await accounts?.close();
    await admin?.end();
  });

  it("registers a user end to end, and the passcode then works for approvals", async () => {
    const { token } = await accounts.createInvite(PHONE);
    expect((await accounts.describeInvite(token)).phoneHint).toMatch(/^\+1•+\d\d$/);
    await accounts.sendPhoneCode(token);
    expect(texts[texts.length - 1].to).toBe(PHONE);

    await expect(accounts.register({ token, code: "000000", name: "Ada", passcode: "482917", dailyCapUsd: 300 })).rejects.toThrow(/not right/);
    const { userId, telegramCode } = await accounts.register({ token, code: codeFrom(), name: "Ada", passcode: "482917", dailyCapUsd: 300 });
    expect(created).toEqual([userId]);

    expect(await accounts.userFor("voice", PHONE)).toBe(userId);
    const store = new PgStore();
    expect(await store.checkPasscode(userId, "482917")).toBe("ok");
    expect(await store.checkPasscode(userId, "000000")).toBe("wrong");
    await store.close();
    const row = (await admin.query("select daily_cap_cents, pin_hash from users where id = $1", [userId])).rows[0];
    expect(row.daily_cap_cents).toBe(30000);
    expect(row.pin_hash).not.toContain("482917");

    expect(await accounts.linkTelegram("not-the-code", "555")).toBeUndefined();
    expect(await accounts.linkTelegram(telegramCode, "tg-777")).toBe(userId);
    expect(await accounts.linkTelegram(telegramCode, "tg-888")).toBeUndefined();
    expect(await accounts.contactOf(userId)).toEqual({ name: "Ada", phone: PHONE, telegramChatId: "tg-777" });

    await expect(accounts.register({ token, code: codeFrom(), name: "Eve", passcode: "482917", dailyCapUsd: 300 })).rejects.toThrow(/not valid any more/);
    await expect(accounts.createInvite(PHONE)).rejects.toThrow(/already has an account/);
  }, 30000);

  it("refuses an invite that does not exist", async () => {
    await expect(accounts.sendPhoneCode("made-up-token")).rejects.toThrow(/not valid any more/);
  });
});
