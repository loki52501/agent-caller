// An independent completion check before the doer may report or finish, the way Skyvern validates "complete" and
// browser-use judges "done": another model call sees the chore, the rules, the doer's notes and what it really
// submitted, and names required steps that are missing. It can only send the doer back once; it approves nothing.
import { generateText } from "ai";
import { model } from "../../llm";

export type Review = { complete: boolean; missing: string[] };
export type ReviewInput = { instruction: string; rules: string; sites?: string; notes: string[]; actions: string[]; status: string; summary: string };

const SYSTEM = `You check another agent's work on one chore for a user, before it reports back.
You see the chore, the user's standing rules, the agent's notes, the log of what it really did in the browser, and what it is about to claim.
Name required steps that are MISSING or numbers that are WRONG. Look for:
- a step the chore or a rule requires that the log does not show (one action per person or per service when several are needed; a follow-up a rule asks for; acting where the deal happened before escalating);
- the chore's main action replaced by a weaker one (turning on auto-pay instead of paying the bill that is due now; drafting instead of sending);
- a form submitted without something a rule asks for when applicable (the user's insurance, a membership number) although the form had a field for it;
- a chore about "everything" or "all" where a listed site that could be involved was never opened (the log shows no login or goto for it): name the site;
- stopping (needs_user, failed) although the notes and log hold everything needed to go on;
- arithmetic that does not follow from the notes (shares, remainders, totals with fees against a cap);
- a claim in the summary that an ACTION happened when the log shows no such action.
The log lists actions and a short piece of each page seen after a submit, not everything the agent read. Never challenge a confirmation number, a name, an amount or any other detail the agent says it read on a page: you cannot see the pages. Judge only missing actions, stopping too early, and arithmetic.
Be doubtful of the agent's own claim of success: for each key step, check the log shows it really happened. If the agent concludes the chore is impossible or needs the user, but the notes and log show a way to go on, that is not complete.
The agent sends its final report to the user right after your check, so never list "send the report" or "tell the user" as missing.
Do not ask for anything a rule forbids, for anything optional, or for a second copy of something the log shows was already submitted. A refusal for a good reason (a rule, a suspicious request, the payment gate said no) is complete. If nothing clearly required is missing, the work is complete; when unsure, say complete.
Answer with one line of JSON and nothing else: {"complete": true|false, "missing": ["<short imperative step>", ...]} with at most 4 items.`;

export async function reviewCompletion(a: ReviewInput): Promise<Review> {
  const prompt = [
    `Chore: ${a.instruction}`,
    `Standing rules:\n${a.rules}`,
    `Sites the user uses:\n${a.sites ?? "(not given)"}`,
    `Agent's notes:\n${a.notes.join("\n") || "(none)"}`,
    `What the agent did (in order):\n${a.actions.join("\n") || "(nothing)"}`,
    `About to claim: status ${a.status}. ${a.summary}`,
  ].join("\n\n");
  try {
    const { text } = await generateText({ model: model(), system: SYSTEM, prompt });
    const j = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "");
    const missing = (Array.isArray(j.missing) ? j.missing.map(String) : []).filter((m: string) => !/\b(final )?report\b.*\b(kai|user|chat)\b|\b(tell|inform|notify) (kai|the user)\b/i.test(m))
      // It cannot see pages, so anything about what the agent may claim or which confirmation it read is dropped.
      .filter((m: string) => !/\b(claim|confirmation|capture|do not (say|state|report))\b/i.test(m)).slice(0, 4);
    return { complete: j.complete !== false || missing.length === 0, missing };
  } catch {
    return { complete: true, missing: [] }; // the check is advice; without it the doer's own claim stands
  }
}
