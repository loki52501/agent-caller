// Everything the user hears. Fixed template plus intent fields. No model writes this.
import type { PaymentIntent } from "@/contracts/types";

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: [number, string][] = [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];

export function numberToWords(n: number): string {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : "");
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${numberToWords(n % 100)}` : ""}`;
  for (const [size, name] of SCALES)
    if (n >= size) return `${numberToWords(Math.floor(n / size))} ${name}${n % size ? ` ${numberToWords(n % size)}` : ""}`;
  return String(n);
}

export function amountInWords(amountCents: number): string {
  const dollars = Math.floor(amountCents / 100);
  const cents = amountCents % 100;
  const d = `${numberToWords(dollars)} ${dollars === 1 ? "dollar" : "dollars"}`;
  const c = `${numberToWords(cents)} ${cents === 1 ? "cent" : "cents"}`;
  if (!cents) return d;
  return dollars ? `${d} and ${c}` : c;
}

export const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** XML-safe text, ready to sit inside <Say>. */
export const approvalSentence = (intent: PaymentIntent) =>
  `This is your agent. I am about to pay ${amountInWords(intent.amountCents)} to ${escapeXml(intent.payee)}.`;

const PROMPT = "Enter your passcode, then press pound, to approve. Or hang up to cancel.";

/** `sentence` must already be XML-safe. */
export const twimlGather = (sentence: string, actionUrl: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="dtmf" finishOnKey="#" timeout="10" ` +
  `action="${escapeXml(actionUrl)}" method="POST" actionOnEmptyResult="true"><Say>${sentence} ${PROMPT}</Say></Gather><Hangup/></Response>`;

/** `text` must already be XML-safe. */
export const twimlSay = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${text}</Say><Hangup/></Response>`;

export const twimlEmpty = () => `<?xml version="1.0" encoding="UTF-8"?><Response/>`;
