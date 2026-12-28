import test from "node:test";
import assert from "node:assert/strict";
import { LlmInvalidJsonError } from "./llm";
import {
  fixCommonMistakes,
  parseGrammarResult,
  scoreFor,
  validateGrammarResult,
  wordChanges,
} from "./grammarResult";

const FIXED = {
  corrected: "I went to school yesterday.",
  score: 90,
  improvements: ['Changed "goed" to "went".'],
  explanation: "Use the past tense 'went' with 'yesterday'.",
};

test("direct valid JSON validates all required Grammar Check fields", () => {
  assert.deepEqual(parseGrammarResult(JSON.stringify(FIXED)), FIXED);
});

test("JSON inside Markdown fences is parsed and validated", () => {
  assert.deepEqual(
    parseGrammarResult("```json\n" + JSON.stringify(FIXED) + "\n```"),
    FIXED,
  );
});

test("JSON surrounded by explanatory text is parsed and validated", () => {
  assert.deepEqual(
    parseGrammarResult(
      "Here is the correction:\n" + JSON.stringify(FIXED) + "\nLet me know if you need more help.",
    ),
    FIXED,
  );
});

test("plain-text response with no JSON throws LlmInvalidJsonError", () => {
  assert.throws(() => parseGrammarResult("Fix: use went instead of goed."), LlmInvalidJsonError);
});

test("malformed JSON throws LlmInvalidJsonError", () => {
  assert.throws(
    () => parseGrammarResult('{"corrected": "I went to school yesterday.", "score": }'),
    LlmInvalidJsonError,
  );
});

test("already-correct grammar input succeeds with identical corrected text", () => {
  const alreadyCorrect = {
    corrected: "She goes to school every day.",
    score: 100,
    improvements: [],
    explanation: "No changes needed.",
  };
  const parsed = parseGrammarResult(JSON.stringify(alreadyCorrect));
  assert.equal(parsed.corrected, alreadyCorrect.corrected);
  assert.equal(parsed.score, 100);
  assert.deepEqual(parsed.improvements, []);
  assert.equal(parsed.explanation, "No changes needed.");
});

test("actual grammar scoring: unchanged grammatically correct text scores 100", () => {
  const original = "She goes to school every day.";
  const parsed = parseGrammarResult(
    JSON.stringify({
      corrected: original,
      score: 100,
      improvements: [],
      explanation: "No changes needed.",
    }),
  );
  const corrected = fixCommonMistakes(parsed.corrected);
  const changes = wordChanges(original, corrected);
  const computedScore = scoreFor(original, corrected, changes);
  const score = Math.min(parsed.score, computedScore);

  assert.equal(corrected, original);
  assert.deepEqual(changes, []);
  assert.equal(computedScore, 100);
  assert.equal(score, 100);
});

test("missing or invalid required fields throw LlmInvalidJsonError", () => {
  assert.throws(() => validateGrammarResult({ ...FIXED, corrected: undefined }), LlmInvalidJsonError);
  assert.throws(() => validateGrammarResult({ ...FIXED, score: 150 }), LlmInvalidJsonError);
  assert.throws(() => validateGrammarResult({ ...FIXED, improvements: "one fix" }), LlmInvalidJsonError);
  assert.throws(() => validateGrammarResult({ ...FIXED, explanation: undefined }), LlmInvalidJsonError);
});
