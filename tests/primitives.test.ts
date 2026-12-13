import { describe, expect, it } from "vitest";
import { primitiveOf, toolsByPrimitive } from "../agent/primitives";

describe("primitiveOf", () => {
  it("sorts the doer's and the gatekeeper's steps into the four primitives", () => {
    expect(primitiveOf({ kind: "tool_call", tool: "observe" })).toBe("observe");
    expect(primitiveOf({ kind: "reasoning" })).toBe("reason");
    expect(primitiveOf({ kind: "tool_call", tool: "policy" })).toBe("reason");
    expect(primitiveOf({ kind: "tool_call", tool: "click" })).toBe("act");
    expect(primitiveOf({ kind: "tool_call", tool: "propose_payment" })).toBe("act");
    expect(primitiveOf({ kind: "verify", tool: "page" })).toBe("reinforce");
    expect(primitiveOf({ kind: "reasoning", tool: "retry" })).toBe("reinforce");
  });

  it("treats a verify step as reinforce whatever tool made it", () => {
    expect(primitiveOf({ kind: "verify", tool: "click" })).toBe("reinforce");
  });

  it("treats a tool it has never heard of as an action", () => {
    expect(primitiveOf({ kind: "tool_call", tool: "some_new_tool" })).toBe("act");
  });

  it("puts every known tool in exactly one group", () => {
    const groups = toolsByPrimitive();
    const all = Object.values(groups).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(groups.reinforce).toContain("retry");
  });
});
