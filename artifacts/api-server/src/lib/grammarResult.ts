import { LlmInvalidJsonError, parseJsonLoose } from "./llm";

export interface WordChange {
  from: string;
  to: string;
}

export interface GrammarResult {
  corrected: string;
  score: number;
  improvements: string[];
  explanation: string;
}

// Pure grammar helpers moved verbatim from routes/grammar.ts so the actual
// scoring logic is directly unit-testable without importing Express/DB modules.

function wordTokens(text: string): string[] {
  // Ignore punctuation and hyphenation: "well written" and "well-written"
  // should not be counted as two grammar errors.
  return text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
}

/** Word-level edit alignment, grouped into readable phrase replacements. */
export function wordChanges(original: string, corrected: string): WordChange[] {
  const a = wordTokens(original);
  const b = wordTokens(corrected);
  type Choice = "equal" | "replace" | "delete" | "insert";
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  const choice: Choice[][] = Array.from({ length: a.length + 1 }, () =>
    Array<Choice>(b.length + 1).fill("equal"),
  );

  for (let i = 1; i <= a.length; i++) {
    dp[i][0] = i;
    choice[i][0] = "delete";
  }
  for (let j = 1; j <= b.length; j++) {
    dp[0][j] = j;
    choice[0][j] = "insert";
  }

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      const diagonal = dp[i - 1][j - 1] + (same ? 0 : 1);
      const deletion = dp[i - 1][j] + 1;
      const insertion = dp[i][j - 1] + 1;
      if (same && diagonal <= deletion && diagonal <= insertion) {
        dp[i][j] = diagonal;
        choice[i][j] = "equal";
      } else if (diagonal <= deletion && diagonal <= insertion) {
        // A replacement costs one edit, so prefer it over delete + insert.
        dp[i][j] = diagonal;
        choice[i][j] = "replace";
      } else if (deletion <= insertion) {
        dp[i][j] = deletion;
        choice[i][j] = "delete";
      } else {
        dp[i][j] = insertion;
        choice[i][j] = "insert";
      }
    }
  }

  type Op = { type: "equal" | "delete" | "insert"; value: string };
  const ops: Op[] = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    const move = choice[i][j];
    if (move === "equal" && i > 0 && j > 0) {
      ops.unshift({ type: "equal", value: a[i - 1] });
      i--;
      j--;
    } else if (move === "replace" && i > 0 && j > 0) {
      ops.unshift({ type: "delete", value: a[i - 1] });
      ops.unshift({ type: "insert", value: b[j - 1] });
      i--;
      j--;
    } else if (move === "delete" && i > 0) {
      ops.unshift({ type: "delete", value: a[i - 1] });
      i--;
    } else if (j > 0) {
      ops.unshift({ type: "insert", value: b[j - 1] });
      j--;
    }
  }

  // Merge each contiguous changed hunk into one phrase replacement so the UI
  // says `Changed "are going" to "went"` instead of a chain of shifted words.
  const changes: WordChange[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].type === "equal") {
      index++;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < ops.length && ops[index].type !== "equal") {
      if (ops[index].type === "delete") removed.push(ops[index].value);
      else added.push(ops[index].value);
      index++;
    }
    if (removed.length && added.length) {
      changes.push({ from: removed.join(" "), to: added.join(" ") });
    } else if (removed.length) {
      changes.push({ from: removed.join(" "), to: "" });
    } else {
      changes.push({ from: "", to: added.join(" ") });
    }
  }
  return changes.filter((change) => change.from !== change.to);
}

function editDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

/** Conservative post-corrections for patterns the small local model often leaves behind. */
export function fixCommonMistakes(text: string): string {
  return text
    .replace(/\b(i)\s+are\b/gi, "$1 am")
    .replace(/\b(he|she|it)\s+don't\b/gi, "$1 doesn't")
    .replace(/\b(don't|doesn't)\s+have\s+no\b/gi, "$1 have any")
    .replace(/\b(he|she|it)\s+go\b/gi, "$1 goes")
    .replace(/\b(dont)\b/gi, "don't")
    .replace(
      /\b(am|is|are)\s+going\s+to\s+([^,.;!?]+?)\s+yesterday\b/gi,
      (_match, _verb: string, place: string) => `went to ${place} yesterday`,
    );
}

export function scoreFor(original: string, corrected: string, changes: WordChange[]): number {
  if (corrected === original) return 100;
  if (changes.length === 0) return 99; // punctuation/spacing polish only
  const distance = editDistance(original, corrected);
  const penalty = changes.length * 8 + Math.min(24, Math.ceil(distance / 3));
  return Math.max(35, 100 - penalty);
}

/**
 * Validates the four required Grammar Check fields.
 * `corrected` may equal the original text — already-correct input is valid.
 * Error messages are fixed strings: no user text or credentials are included.
 */
export function validateGrammarResult(value: unknown): GrammarResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LlmInvalidJsonError("Grammar check: model did not return a JSON object");
  }
  const obj = value as Record<string, unknown>;

  if (typeof obj.corrected !== "string" || !obj.corrected.trim()) {
    throw new LlmInvalidJsonError("Grammar check: missing or invalid 'corrected' field");
  }
  if (
    typeof obj.score !== "number" ||
    !Number.isFinite(obj.score) ||
    obj.score < 0 ||
    obj.score > 100
  ) {
    throw new LlmInvalidJsonError("Grammar check: missing or invalid 'score' field");
  }
  if (
    !Array.isArray(obj.improvements) ||
    !obj.improvements.every((item) => typeof item === "string")
  ) {
    throw new LlmInvalidJsonError("Grammar check: missing or invalid 'improvements' field");
  }
  if (typeof obj.explanation !== "string") {
    throw new LlmInvalidJsonError("Grammar check: missing or invalid 'explanation' field");
  }

  return {
    corrected: obj.corrected.trim(),
    score: Math.round(obj.score),
    improvements: obj.improvements as string[],
    explanation: obj.explanation,
  };
}

/** Parses raw model output (direct/fenced/text-surrounded JSON) and validates required fields. */
export function parseGrammarResult(raw: string): GrammarResult {
  return validateGrammarResult(parseJsonLoose(raw));
}
