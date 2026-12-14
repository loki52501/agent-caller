// Which model each part of the agent uses, changeable while it runs.
// The owner sets these in the console; they live in the settings table and are re-read every
// few seconds, so a change takes effect on the next model call with no restart.
//   talk   the model that talks with the user, on chat and text
//   doer   the browser agent and the gatekeeper's objection
//   voice  the model on phone calls
import pg from "pg";

export type Role = "talk" | "doer" | "voice";
export const ROLES: Role[] = ["talk", "doer", "voice"];
const DEFAULTS: Record<Role, string> = {
  talk: process.env.LLM_MODEL_TALK || process.env.LLM_MODEL || "gpt-5.4",
  doer: process.env.LLM_MODEL || "gpt-5.4",
  // Phone calls run inside Vapi, which offers its own list of models. With Claude as the provider the newest it has
  // is Sonnet 5.5 (it has no Opus 5.5), so that is the voice default.
  voice: process.env.LLM_MODEL_VOICE || (process.env.LLM_PROVIDER === "anthropic" ? "claude-sonnet-5-5" : "gpt-4.1"),
};

const current: Record<Role, string> = { ...DEFAULTS };
let pool: pg.Pool | undefined;
let started = false;

async function refresh() {
  if (!pool) return;
  try {
    const r = await pool.query("select key, value from settings where key like 'model.%'");
    const seen = new Map(r.rows.map((x) => [String(x.key).slice(6), String(x.value)]));
    for (const role of ROLES) current[role] = seen.get(role) || DEFAULTS[role];
  } catch {
    // The database is unreachable: keep the last known choice.
  }
}

/** Starts the background refresh once. Safe to call from anywhere, any number of times. */
export function watchModelSettings(connectionString = process.env.SMOL_DATABASE_URL_AGENT || process.env.SMOL_DATABASE_URL) {
  if (started || !connectionString) return;
  started = true;
  pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000 });
  void refresh();
  setInterval(() => void refresh(), 15_000).unref();
}

/** The model id for a role right now. */
export function modelFor(role: Role): string {
  watchModelSettings();
  return current[role];
}
export const modelDefaults = () => ({ ...DEFAULTS });
/** The voice model for a phone call. A model that does not belong to the provider would make Vapi reject the call, so it falls back to that provider's default. */
export function voiceModel(): string {
  const m = modelFor("voice");
  const claude = /^claude-/i.test(m);
  return voiceProvider() === "anthropic" ? (claude ? m : "claude-sonnet-5-5") : claude ? "gpt-4.1" : m;
}

/** The provider name Vapi wants for the voice model. */
export const voiceProvider = (): "anthropic" | "openai" => (process.env.LLM_PROVIDER === "anthropic" ? "anthropic" : "openai");
