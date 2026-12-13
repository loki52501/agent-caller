import { describe, expect, it } from "vitest";
import { retryPrompt, submittedActions } from "@/lib/agent/doer/mistakes";

const st = (tool: string, input: object, output: object) => ({ runId: "r", kind: "tool_call", persona: "doer", tool, input, output }) as never;

describe("what an attempt already submitted", () => {
  const steps = [
    st("goto", { url: "http://peerpay.example/request" }, { success: true }),
    st("fill", { target: "#handle", value: "@leo.b" }, { success: true }),
    st("fill", { target: "#amount", value: "255" }, { success: true }),
    st("click", { target: "B1" }, { success: true, message: "Clicked on the element with text label: Request" }),
    st("click", { target: "L1" }, { success: true, message: "Clicked on the element with text label: Activity" }),
    st("fill", { target: "#q", value: "x" }, { success: true }),
    st("click", { target: "B2" }, { blocked: true, message: "blocked" }),
  ];
  it("lists submitted forms with their values, not links or blocked clicks", () => {
    expect(submittedActions(steps)).toEqual(['Submitted "Request" with #handle=@leo.b, #amount=255']);
  });
  it("the retry prompt forbids sending them again", () => {
    const p = retryPrompt("Split costs", 2, ["x"], submittedActions(steps));
    expect(p).toContain("Never submit the same thing again");
    expect(p).toContain("@leo.b");
    expect(retryPrompt("Split costs", 2, ["x"])).not.toContain("really submitted");
  });
});
