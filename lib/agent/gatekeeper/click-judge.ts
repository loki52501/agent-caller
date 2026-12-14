// The click guard's model. Words alone cannot tell "Book" that opens the seller's page from "Book" that buys the seat,
// so a separate model, not the doer, reads the page and says which it is. It only ever lets a step-forward click
// through. Code keeps two things out of its hands: a label that names money (pay, buy, order, checkout...) and any
// page with card fields. Those stay behind the payment gate and the user's passcode. An error counts as "finalizes".
import { generateText } from "ai";
import { model } from "../../llm";

const SYSTEM = `You judge one click that a browser agent wants to make for a user. Decide whether the click FINALIZES something or only MOVES FORWARD.
FINALIZES: it completes a purchase, booking, reservation, registration, sign-up, application, cancellation, message or any submission that takes effect when clicked.
MOVES FORWARD: it opens a result, selects an option, shows fares or details, goes to the next step or to the seller's page, where the user can still stop before anything takes effect.
If the click could charge a saved card or other stored payment method with no further step (a one-click subscribe or reorder, a confirm on a page that already shows the payment method), it FINALIZES. A "Subscribe", "Checkout" or "Add to cart" that only opens a checkout where a card still has to be entered MOVES FORWARD.
Judge from the button's label and the page, not from what the agent says. When unsure, answer finalizes true.
Answer with one line of JSON and nothing else: {"finalizes": true|false, "reason": "<one short sentence>"}`;

export type ClickVerdict = { finalizes: boolean; reason: string };
export type ClickJudge = (click: { label: string; url: string; pageText: string; instruction: string }) => Promise<ClickVerdict>;

const CARD_FIELD = /card.?(number|no)|cc-?num|cvv|cvc|security.?code|expir/i;
// Subscribe, checkout, order and add to cart are left to the judge: on most sites they open the next step.
const MONEY_LABEL = /\bpay|purchas|\bbuy|place (your )?order|transfer|\bwire|withdraw|deposit|charge|refund|donat/i;

/** Code's own line: these never go to the model. */
// A page that names a stored way to pay (a saved card, "billed to Visa ending 4242") can charge on one click, so a
// click there is never left to a model. The whole page text is searched, not just its start.
const SAVED_METHOD = /\bending (in )?\d{4}\b|[•*xX·]{2,}\s?\d{4}\b|\bsaved (card|payment)|\b(card|payment method) on file\b|\bbilled to\b|\bdefault (card|payment)|\b(visa|mastercard|amex|american express|discover)\b[^.\n]{0,40}\d{4}\b|\bpay(ing)? with (your )?(saved|stored)|\b1-click\b|\bone-click\b/i;

export const judgeable = (label: string, page: { form?: string; text: string; cardFields?: boolean }): boolean =>
  !page.cardFields && !MONEY_LABEL.test(label) && !SAVED_METHOD.test(page.text) && !CARD_FIELD.test(page.form ?? "") && !/card number|cvv|cvc/i.test(page.text.slice(0, 20000));

export const modelClickJudge: ClickJudge = async ({ label, url, pageText, instruction }) => {
  try {
    const { text } = await generateText({
      model: model(),
      system: SYSTEM,
      prompt: `The user asked for: ${instruction.slice(0, 600)}\nPage address: ${url}\nButton or link label: "${label}"\nPage text (start):\n${pageText.replace(/\s+/g, " ").slice(0, 3500)}`,
    });
    const j = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "null") as { finalizes?: unknown; reason?: unknown } | null;
    return typeof j?.finalizes === "boolean" ? { finalizes: j.finalizes, reason: String(j.reason ?? "").slice(0, 200) } : { finalizes: true, reason: "The judge gave no usable answer." };
  } catch (e) {
    return { finalizes: true, reason: `The judge failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
  }
};
