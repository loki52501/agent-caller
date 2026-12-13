// What to ask before starting a chore. A keyword-matched checklist per kind of request:
// the things that must be known, and a few preferences worth one question. Code picks the
// checklist; the talking model decides which items the user or the memory already answered.
// Pattern taken from the owner's Browser_agent project (voice/intake.ts).
import type { MemoryItem } from "../contracts/types";

type Checklist = { kind: string; match: RegExp; required: string[]; preferences: string[] };

// Order matters: the first match wins, so the specific kinds come before the general ones.
const CHECKLISTS: Checklist[] = [
  { kind: "dispute a charge", match: /\b(dispute|chargeback|unrecogni[sz]ed|fraud|wrong charge)\b/i, required: ["which charge (merchant, amount, date)"], preferences: ["what outcome you want"] },
  { kind: "cancel something", match: /\b(cancel|unsubscribe|stop my)\b/i, required: ["which membership or subscription"], preferences: ["cancel now or at the end of the period"] },
  { kind: "movie or event tickets", match: /\b(movie|film|ticket|show|concert|theat(er|re)|seat)s?\b/i, required: ["which title or event", "which city or venue", "which day and time"], preferences: ["how many seats", "where to sit"] },
  { kind: "travel", match: /\b(flight|fly|train|hotel|trip|airfare)\b/i, required: ["from where and to where", "which dates"], preferences: ["fare type or budget", "seat or bag needs"] },
  { kind: "a ride", match: /\b(cab|ride|taxi|uber|lyft)\b/i, required: ["pickup place", "destination", "when"], preferences: [] },
  { kind: "food", match: /\b(food|dinner|lunch|breakfast|restaurant|deliver(y|ed)?|takeout|pizza)\b/i, required: ["what to order or which restaurant", "delivery address or pickup"], preferences: ["budget", "dietary needs"] },
  { kind: "register for an event", match: /\b(register|sign me up|rsvp|conference|hackathon|meetup|webinar|workshop)\b/i, required: ["which event"], preferences: ["which ticket type"] },
  { kind: "pay a bill", match: /\b(pay|bill|invoice|rent|statement|due)\b/i, required: ["which bill or payee"], preferences: ["which account to pay from"] },
  { kind: "buy something", match: /\b(buy|purchase|order|get me)\b/i, required: ["exactly what to buy"], preferences: ["budget", "which store"] },
];

const LOOKUP = /^\s*(what|when|where|who|which|how|is|are|does|do|did|can|could|check|find|look up|search|show|tell me|compare)\b/i;

export type Intake = {
  kind: string;
  /** A plain lookup needs no questions: just do it. */
  lookup: boolean;
  required: string[];
  preferences: string[];
  /** Remembered items that may already answer something on the list. */
  fromMemory: string[];
};

export function prepareRequest(request: string, memory: MemoryItem[] = []): Intake {
  const list = CHECKLISTS.find((c) => c.match.test(request));
  const commits = /\b(pay|buy|book|order|cancel|register|sign me up|dispute|purchase|reserve)\b/i.test(request);
  const lookup = LOOKUP.test(request) && !commits;
  if (!list || lookup) return { kind: lookup ? "a lookup" : "something else", lookup: true, required: [], preferences: [], fromMemory: [] };
  const words = new Set((`${list.kind} ${list.required.join(" ")} ${list.preferences.join(" ")} ${request}`.toLowerCase().match(/[a-z]{4,}/g) ?? []));
  const fromMemory = memory
    .filter((m) => m.kind !== "task" && (`${m.key} ${m.value}`.toLowerCase().match(/[a-z]{4,}/g) ?? []).some((w) => words.has(w)))
    .map((m) => `${m.key}: ${m.value}`);
  return { kind: list.kind, lookup: false, required: list.required, preferences: list.preferences.slice(0, 2), fromMemory };
}
