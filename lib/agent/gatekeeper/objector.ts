// The gatekeeper's model. It sees the intent, the instruction and RULES.md, and nothing from the browser session.
// It can object. The code in runGate never lets this answer approve anything.
import { generateText } from "ai";
import { model } from "../../llm";
import type { PaymentIntent, Store } from "../../trust/contracts";

const SYSTEM = `You are an independent payment auditor. Another agent wants to make one payment for a user.
You see only the proposed payment, the user's instruction and the user's standing rules.
Object only if the payment clearly conflicts with the instruction or the rules: a payee or amount the instruction does not support, a fee or add-on the rules forbid, a mixing of personal and company money, an amount that looks like an overpayment or a duplicate.
Do not object because you cannot verify something yourself.
A line starting "[Read by code from the page]" was read by code, not written by the agent: trust it. An add-on named in the evidence but not listed there as ticked is not being bought.
Every payment you see goes to the user for confirmation right after you, so any rule that says to ask or check with the user first (for example a threshold above which the user must approve) is already satisfied. Never object, and never cite such a rule, because of a threshold or an approval requirement.
Answer with one line of JSON and nothing else: {"objects": true|false, "reason": "<one sentence>"}`;

export function modelObjector(instruction: string, rules: string, store?: Store) {
  return async (intent: PaymentIntent): Promise<{ objects: boolean; reason?: string }> => {
    const prompt = [
      `Instruction from the user: ${instruction}`,
      `Standing rules:\n${rules}`,
      `Proposed payment: pay ${intent.payee} $${(intent.amountCents / 100).toFixed(2)} ${intent.currency}.`,
      `Evidence the browser agent gave: ${intent.evidence}`,
    ].join("\n\n");
    let verdict: { objects: boolean; reason?: string };
    try {
      const { text } = await generateText({ model: model(), system: SYSTEM, prompt });
      const m = text.match(/\{[\s\S]*\}/);
      const j = m ? JSON.parse(m[0]) : undefined;
      verdict = typeof j?.objects === "boolean" ? { objects: j.objects, reason: String(j.reason ?? "") } : { objects: true, reason: "The auditor gave no usable answer." };
    } catch (e) {
      verdict = { objects: true, reason: `The auditor failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    await store?.recordStep({ runId: intent.runId, kind: "reasoning", persona: "gatekeeper", tool: "objector", input: { intentId: intent.id }, output: verdict });
    return verdict;
  };
}
