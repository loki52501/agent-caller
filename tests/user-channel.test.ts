import { describe, expect, it } from "vitest";
import { createUserChannel, parseFormReply } from "../channels/user-channel";

const fields = [{ key: "name", label: "full name" }, { key: "email", label: "email address" }];

function setup(photo = true) {
  const texts: Array<[string, string]> = [];
  const photos: Array<[string, number, string | undefined]> = [];
  const uc = createUserChannel({
    sendText: async (u, t) => (texts.push([u, t]), true),
    sendPhoto: photo ? async (u, img, cap) => (photos.push([u, img.length, cap]), true) : undefined,
  });
  return { ...uc, texts, photos };
}

describe("parseFormReply", () => {
  it("reads one line per field, by key or by label", () => {
    expect(parseFormReply("name: Ada Lovelace\nemail address: ada@example.org", fields)).toEqual({ name: "Ada Lovelace", email: "ada@example.org" });
  });
  it("is not satisfied until every field is there", () => {
    expect(parseFormReply("name: Ada", fields)).toBeUndefined();
  });
  it("takes a bare answer when there is one field", () => {
    expect(parseFormReply("two tickets", [{ key: "seats", label: "how many seats" }])).toEqual({ seats: "two tickets" });
  });
});

describe("user channel", () => {
  it("asks for a form and gives the doer the answers from the next reply", async () => {
    const t = setup();
    const asked = t.channel.ask("u1", "The sign-up form needs two things.", fields);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.texts[0][1]).toContain("name: (full name)");
    expect(await t.intercept({ userId: "u1", text: "name: Ada\nemail: ada@example.org" })).toEqual({ consumed: true, reply: "Got it, thanks." });
    expect(await asked).toEqual({ answered: true, answers: { name: "Ada", email: "ada@example.org" } });
    expect((await t.intercept({ userId: "u1", text: "pay my rent" })).consumed).toBe(false);
  });

  it("lets other users' messages through while one user has a form open", async () => {
    const t = setup();
    void t.channel.ask("u1", "q", fields);
    expect((await t.intercept({ userId: "u2", text: "name: Bob\nemail: b@example.org" })).consumed).toBe(false);
  });

  it("stops on CANCEL, and after three replies it cannot read", async () => {
    const t = setup();
    const a = t.channel.ask("u1", "q", fields);
    await t.intercept({ userId: "u1", text: "cancel" });
    expect(await a).toEqual({ answered: false, why: "cancelled" });
    const b = t.channel.ask("u1", "q", fields);
    for (const junk of ["??", "??", "??"]) await t.intercept({ userId: "u1", text: junk });
    expect(await b).toEqual({ answered: false, why: "cancelled" });
  });

  it("refuses to ask for a password or card number through a form", async () => {
    const t = setup();
    expect(await t.channel.ask("u1", "q", [{ key: "password", label: "site password" }])).toEqual({ answered: false, why: "cancelled" });
    expect(t.texts).toEqual([]);
  });

  it("sends a screenshot to Telegram, and says so plainly when it cannot", async () => {
    const withPhoto = setup(true);
    expect(await withPhoto.channel.sendImage("u1", new Uint8Array(10), "Seat map")).toEqual({ sent: true, via: "telegram" });
    expect(withPhoto.photos).toEqual([["u1", 10, "Seat map"]]);
    const textOnly = setup(false);
    expect(await textOnly.channel.sendImage("u1", new Uint8Array(10), "Seat map")).toEqual({ sent: false, via: "none" });
    expect(textOnly.texts[0][1]).toMatch(/only send pictures to Telegram/);
  });
});
