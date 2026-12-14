// Pluggable LLM. Default: OpenAI. Set LLM_PROVIDER=anthropic, or point LLM_BASE_URL at any
// OpenAI-compatible endpoint (OpenRouter, Groq, vLLM, Ollama...).
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { config } from "./config";
import { modelFor, type Role } from "../agent/model-settings";

/** The model for a role. The owner can change each role's model in the console while the agent runs. */
export function model(role: Role = "doer") {
  const { provider } = config.llm;
  const name = modelFor(role);
  if (provider === "anthropic") return createAnthropic()(name);
  if (provider === "openai") {
    const baseURL = process.env.LLM_BASE_URL;
    // OpenAI itself uses the Responses API; compatible gateways get Chat Completions.
    return baseURL ? createOpenAI({ baseURL, apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY }).chat(name) : createOpenAI()(name);
  }
  throw new Error(`Unknown LLM_PROVIDER "${provider}". Use "openai" or "anthropic", or add yours in lib/llm.ts.`);
}

/** The model the doer's helper agents run on: a fast one, since each helper does one small look-up. HELPER_MODEL overrides it. */
export function helperModel() {
  const { provider } = config.llm;
  if (provider === "anthropic") return createAnthropic()(process.env.HELPER_MODEL || "claude-sonnet-5-5");
  const baseURL = process.env.LLM_BASE_URL;
  // A gateway (Ollama, Groq, vLLM) serves its own models, so the helper uses the configured one there.
  const name = process.env.HELPER_MODEL || (baseURL ? modelFor("doer") : "gpt-5.4-mini");
  return baseURL ? createOpenAI({ baseURL, apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY }).chat(name) : createOpenAI()(name);
}
