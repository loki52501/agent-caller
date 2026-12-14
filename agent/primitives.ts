// The four things an agent step can be. Every tool belongs to exactly one, and the store
// stamps it on each recorded step, so a run reads as a loop: observe, reason, act, reinforce.
//
//   observe    look at the world without changing it
//   reason     decide: the model's own thinking, the rule check, the gatekeeper's objection
//   act        change something: in the browser, toward the user, or in the records
//   reinforce  check that an action worked, or correct course after one that did not
import type { Step } from "../contracts/types";

export type Primitive = "observe" | "reason" | "act" | "reinforce";

const BY_TOOL: Record<string, Primitive> = {
  // observe
  observe: "observe",
  read_page: "observe",
  find_seats: "observe",
  compare_showtime_seats: "observe",
  run_helpers: "observe",
  persona_inbox: "observe",
  status: "observe",
  // reason
  policy: "reason",
  model: "reason",
  objector: "reason",
  click_judge: "reason",
  // act: browser
  goto: "act",
  scroll: "act",
  act: "act",
  press: "act",
  back: "act",
  click_at: "act",
  pick_date: "act",
  wait_for: "observe",
  reason: "reason",
  reinforce: "reinforce",
  login: "act",
  fill: "act",
  select: "act",
  click: "act",
  run_code: "act",
  // act: toward the user
  propose_payment: "act",
  confirm: "act",
  ask_user: "act",
  needs_credentials: "act",
  credentials_filled: "act",
  report_to_user: "act",
  // act: records
  record_receipt: "act",
  vault_save: "act",
  finish: "act",
  start_chore: "act",
  remember: "act",
  forget: "act",
  // reinforce
  page: "reinforce",
  retry: "reinforce",
  lesson: "reinforce",
};

/** A tool composed from the ones above registers which primitive it is, so its steps are stamped like any other. */
export function registerPrimitive(tool: string, primitive: Primitive): void {
  BY_TOOL[tool] = primitive;
}

export function primitiveOf(step: Pick<Step, "kind" | "tool">): Primitive {
  if (step.kind === "verify") return "reinforce";
  if (step.tool && BY_TOOL[step.tool]) return BY_TOOL[step.tool];
  if (step.kind === "reasoning") return "reason";
  // An unknown tool is treated as an action, the kind that most needs to be seen.
  return "act";
}

/** Tools grouped by primitive, for prompts and docs. */
export function toolsByPrimitive(): Record<Primitive, string[]> {
  const out: Record<Primitive, string[]> = { observe: [], reason: [], act: [], reinforce: [] };
  for (const [tool, p] of Object.entries(BY_TOOL)) out[p].push(tool);
  return out;
}
