import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_GROQ_MODEL, resolveGroqModel, chatCompletionOptions, groqFailureCode } from '../lib/groqModel.mjs';
test('empty and retired values resolve to a free-tier supported model', () => {
  for (const value of [undefined, '', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant','qwen/qwen3.6-27b']) assert.equal(resolveGroqModel(value), DEFAULT_GROQ_MODEL);
  assert.equal(resolveGroqModel('openai/gpt-oss-20b'), 'openai/gpt-oss-20b');
});
test('Qwen uses instruct mode to keep short customer replies bounded', () => {
  assert.deepEqual(chatCompletionOptions(DEFAULT_GROQ_MODEL, 120), {model: DEFAULT_GROQ_MODEL, max_completion_tokens:120, reasoning_effort:'none'});
});
test('provider failures have distinct sanitized codes', () => {
  assert.equal(groqFailureCode(401), 'groq_auth');
  assert.equal(groqFailureCode(403), 'groq_access');
  assert.equal(groqFailureCode(400,'model_decommissioned'), 'groq_model');
  assert.equal(groqFailureCode(429), 'rate_limited');
  assert.equal(groqFailureCode(503), 'groq_reply');
});
