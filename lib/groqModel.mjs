// Groq retired the free Llama 3.x models in August 2026. Resolve old deployed
// environment overrides too, not just an empty variable, so a redeploy can recover.
export const DEFAULT_GROQ_MODEL = "qwen/qwen3.8-27b";
const RETIRED_MODELS = new Set([
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "qwen/qwen3.6-27b",
]);
export function resolveGroqModel(configured) {
  const model = configured?.trim();
  return !model || RETIRED_MODELS.has(model) ? DEFAULT_GROQ_MODEL : model;
}
export function chatCompletionOptions(model, tokens) {
  if (model === DEFAULT_GROQ_MODEL) {
    // Instruct mode: no hidden reasoning budget on short customer dialogue.
    return { model, max_completion_tokens: tokens, reasoning_effort: "none" };
  }
  if (model === "openai/gpt-oss-20b" || model === "openai/gpt-oss-120b") {
    return { model, max_completion_tokens: tokens + 512, reasoning_effort: "low" };
  }
  return { model, max_completion_tokens: tokens };
}
export function groqFailureCode(status, code) {
  if (status === 401) return "groq_auth";
  if (status === 403) return "groq_access";
  if (status === 429) return "rate_limited";
  if (["model_decommissioned","model_not_found","model_not_supported"].includes(code) || status === 404) return "groq_model";
  return "groq_reply";
}
