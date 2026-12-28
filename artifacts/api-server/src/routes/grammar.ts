import { Router, type IRouter } from "express";
import { CheckGrammarBody } from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { checkAndIncrementUsage } from "../lib/subscriptionUtils";
import { chatJson, safeErrorForLog } from "../lib/llm";
import {
  fixCommonMistakes,
  scoreFor,
  validateGrammarResult,
  wordChanges,
  type WordChange,
} from "../lib/grammarResult";

const router: IRouter = Router();

/** Unique capital letters in order of appearance, e.g. ["I", "H"]. */
function usedCapitalLetters(text: string): string[] {
  const seen = new Set<string>();
  for (const char of text) {
    if (/[A-Z]/.test(char) && !seen.has(char)) seen.add(char);
  }
  return [...seen];
}

/** Unique punctuation marks in order of appearance, e.g. [".", ",", "'"]. */
function usedPunctuation(text: string): string[] {
  const seen = new Set<string>();
  for (const char of text) {
    if (/[.,!?;:'"()\[\]{}\-—–]/.test(char) && !seen.has(char)) seen.add(char);
  }
  return [...seen];
}

function changeSentence(change: WordChange): string {
  if (change.from && change.to) return `Changed "${change.from}" to "${change.to}".`;
  if (change.from) return `Removed "${change.from}".`;
  return `Added "${change.to}".`;
}

router.post("/grammar/check", requireAuth, async (req, res) => {
  const userId = (req as typeof req & { userId: string }).userId;
  const usage = await checkAndIncrementUsage(userId, "grammar");
  if (!usage.allowed) {
    res.status(402).json({ error: "Daily limit reached", limitType: "grammar", limit: usage.limit, remaining: 0 });
    return;
  }
  const body = CheckGrammarBody.parse(req.body);

  try {
    // llm.ts builds the provider-aware request and throws LlmInvalidJsonError
    // for plain text / malformed JSON.
    const rawResult: unknown = await chatJson({
      system: `You are a professional grammar and writing coach. Correct ALL grammar mistakes in the given text.
Return a JSON response with exactly these fields:
{
  "corrected": "the fully corrected version of the text",
  "score": number from 0-100 (grammar quality score),
  "improvements": ["a clear sentence describing each change"],
  "explanation": "brief overall explanation of the grammar quality and main issues found"
}
Scoring rules:
- Use 100 only when the corrected text is identical to the original.
- If you change anything, the score MUST be below 100. Use 85-95 for one minor fix, 65-84 for several fixes, and below 65 for many serious errors.
- "improvements" must be complete sentences that name the original and corrected words.
Fix subject-verb agreement, tense agreement, articles, double negatives, and spelling.`,
      messages: [
        {
          role: "user",
          content: `Please check the grammar of this text:\n\n${body.text}`,
        },
      ],
      maxTokens: 700,
      temperature: 0,
    });

    // Validates corrected, score, improvements, explanation.
    // Identical `corrected` and original text is valid (already-correct input).
    const result = validateGrammarResult(rawResult);
    const corrected = fixCommonMistakes(result.corrected);
    const changes = wordChanges(body.text, corrected);
    const modelScore = result.score;
    const computedScore = scoreFor(body.text, corrected, changes);
    const score = Number.isFinite(modelScore)
      ? Math.max(0, Math.min(100, Math.min(Math.round(modelScore), computedScore)))
      : computedScore;
    const polishOnly = changes.length === 0 && corrected !== body.text;
    const improvements = changes.length > 0
      ? changes.slice(0, 6).map(changeSentence)
      : polishOnly
        ? ["Polished punctuation and spacing."]
        : ["No changes needed — the text is already grammatically correct."];
    const explanation = changes.length > 0
      ? `The original had ${changes.length} grammar ${changes.length === 1 ? "issue" : "issues"}. ${improvements.join(" ")} The corrected version applies these fixes.`
      : polishOnly
        ? "The wording was already correct; only punctuation or spacing was polished."
        : "The text is already grammatically correct; no changes were needed.";

    res.json({
      original: body.text,
      corrected,
      score,
      improvements,
      explanation,
      capitalLetters: usedCapitalLetters(corrected),
      punctuation: usedPunctuation(corrected),
    });
  } catch (err) {
    req.log.error({ err: safeErrorForLog(err) }, "Grammar check failed");
    res.status(500).json({ error: "Grammar check failed" });
  }
});

export default router;
