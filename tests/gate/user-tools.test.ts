import { afterEach, describe, expect, it, vi } from "vitest";
const evals: string[] = [];
vi.mock("@/lib/agent/doer/page", () => ({ evalRaw: async (_s: string, code: string) => (evals.push(code), "true") }));
import { setUserChannel, type UserChannel } from "@/channels/user-channel";
import { askUser, sendScreenshot } from "@/lib/agent/doer/user-tools";
import type { DoerCtx } from "@/lib/agent/doer/tools";

const ctx = { sessionId: "s1", req: { userId: "u1", mode: "live" } } as unknown as DoerCtx;
const fake = (over: Partial<UserChannel> = {}): UserChannel => ({
  send: async () => true,
  sendImage: vi.fn(async () => ({ sent: true, via: "telegram" as const })),
  ask: vi.fn(async () => ({ answered: true as const, answers: { email: "a@b.c" } })),
  ...over,
});
afterEach(() => { setUserChannel(undefined); evals.length = 0; });

describe("send_screenshot", () => {
  it("blurs secret fields while shooting, then sends the picture to the user", async () => {
    const ch = fake(); setUserChannel(ch);
    const order: string[] = [];
    const r = await sendScreenshot(ctx, "Your invitations", async () => { order.push(evals.length === 1 && evals[0].includes("password") ? "hidden" : "visible"); return new Uint8Array([1]); });
    expect(order).toEqual(["hidden"]);
    expect(evals.at(-1)).toContain("remove");
    expect(ch.sendImage).toHaveBeenCalledWith("u1", new Uint8Array([1]), "Your invitations");
    expect(r.via).toBe("telegram");
  });
  it("says none when no chat is running", async () => {
    expect((await sendScreenshot(ctx, "x", async () => new Uint8Array())).via).toBe("none");
  });
});

describe("ask_user", () => {
  it("asks for plain form fields and returns the answers", async () => {
    const ch = fake(); setUserChannel(ch);
    expect(await askUser(ctx, "Booking form", [{ key: "email", label: "Your email" }])).toEqual({ answered: true, answers: { email: "a@b.c" } });
  });
  it("never asks for passwords, codes or cards", async () => {
    const ch = fake(); setUserChannel(ch);
    for (const f of [{ key: "pw", label: "Password" }, { key: "card", label: "Card number" }, { key: "code", label: "One-time code" }])
      expect((await askUser(ctx, "x", [f])).answered).toBe(false);
    expect(ch.ask).not.toHaveBeenCalled();
  });
  it("reports needs_user when nobody answers", async () => {
    setUserChannel(fake({ ask: async () => ({ answered: false, why: "timeout" }) }));
    expect(await askUser(ctx, "x", [{ key: "name", label: "Full name" }])).toMatchObject({ answered: false });
  });
});
