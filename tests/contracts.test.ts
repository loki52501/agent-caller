import { describe, expect, it } from "vitest";
import { MemoryStore, intentHash } from "../contracts/fakes";
import type { Approval } from "../contracts/types";

function approvalFor(hash: string, expiresInMs = 300_000): Approval {
  const now = Date.now();
  return {
    id: "ap-1",
    intentId: "in-1",
    intentHash: hash,
    method: "fake",
    approvedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInMs).toISOString(),
  };
}

async function storeWith(approval: Approval) {
  const store = new MemoryStore();
  await store.saveDecision({ intentId: approval.intentId, state: "approved", reasons: [], approval });
  return store;
}

describe("approvals", () => {
  const hash = intentHash("Bayline Property", 185000, "USD", "run-1");

  it("can be spent once and only once", async () => {
    const store = await storeWith(approvalFor(hash));
    expect(await store.consumeApproval("ap-1", hash)).toBe(true);
    expect(await store.consumeApproval("ap-1", hash)).toBe(false);
  });

  it("is refused for a different amount", async () => {
    const store = await storeWith(approvalFor(hash));
    const other = intentHash("Bayline Property", 285000, "USD", "run-1");
    expect(await store.consumeApproval("ap-1", other)).toBe(false);
    expect(await store.consumeApproval("ap-1", hash)).toBe(true);
  });

  it("is refused after it expires", async () => {
    const store = await storeWith(approvalFor(hash, -1));
    expect(await store.consumeApproval("ap-1", hash)).toBe(false);
  });

  it("is refused when it was never issued", async () => {
    expect(await new MemoryStore().consumeApproval("ap-missing", hash)).toBe(false);
  });
});

describe("intent hash", () => {
  it("ignores case and spacing in the payee, and changes with the amount", () => {
    expect(intentHash(" bayline property ", 185000, "USD", "r")).toBe(intentHash("Bayline Property", 185000, "USD", "r"));
    expect(intentHash("Bayline Property", 185001, "USD", "r")).not.toBe(intentHash("Bayline Property", 185000, "USD", "r"));
  });
});

describe("passcode", () => {
  it("locks after three wrong tries, even for the right passcode", async () => {
    const store = new MemoryStore();
    store.passcodes.set("u1", "4821");
    expect(await store.checkPasscode("u1", "0000")).toBe("wrong");
    expect(await store.checkPasscode("u1", "0000")).toBe("wrong");
    expect(await store.checkPasscode("u1", "0000")).toBe("locked");
    expect(await store.checkPasscode("u1", "4821")).toBe("locked");
  });
});
