import { describe, expect, it } from "vitest";
import { isCommitLabel } from "@/lib/agent/doer/commit-gate";

describe("public social actions", () => {
  it("need the user's yes in live runs", () => {
    for (const l of ["Connect", "Follow", "Post", "Repost", "Comment", "Like", "Accept", "Send invitation", "Send"]) expect(isCommitLabel(l, true)).toBe(true);
  });
  it("leave reading, opening a message box and cookie banners alone", () => {
    for (const l of ["Message", "My Network", "Posts", "Show all", "Accept cookies"]) expect(isCommitLabel(l, true)).toBe(false);
  });
  it("do not change bench runs", () => {
    expect(isCommitLabel("Post", false)).toBe(false);
  });
});
