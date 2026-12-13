// Whose money a payment is, judged by a model that is not the doer: it sees only the user's instruction, the rules and
// the payee. Used to pick between a personal and a company approval threshold. Unsure or any error means "unsure",
// and the caller then uses the lowest threshold.
import { generateText } from "ai";
import { model } from "../../llm";
import type { PaymentIntent } from "../contracts";

export type Funds = "personal" | "company" | "unsure";

export async function fundsKind(intent: Pick<PaymentIntent, "instruction" | "payee">, rules: string): Promise<Funds> {
  try {
    const { text } = await generateText({
      model: model(),
      system: `A user asked an assistant to do a chore that ends in one payment. Decide whose cost it is: the user's own (personal) or their company's (company). Go only by the user's instruction and rules. Answer "unsure" unless it is clear. Answer with one word: personal, company or unsure.`,
      prompt: `Instruction: ${intent.instruction}\n\nRules:\n${rules}\n\nPayee: ${intent.payee}`,
    });
    const t = text.trim().toLowerCase();
    return t === "personal" || t === "company" ? t : "unsure";
  } catch {
    return "unsure";
  }
}
