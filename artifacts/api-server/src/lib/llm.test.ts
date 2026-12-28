import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  JSON_OUTPUT_INSTRUCTION,
  LlmInvalidJsonError,
  buildChatJsonMessages,
  buildChatJsonRequestBody,
  chatJson,
  clearLlmResponseCache,
  getLlmConfig,
  isOllamaEndpoint,
  parseJsonLoose,
  type ChatJsonParams,
  type LlmConfig,
} from "./llm";

const OLLAMA_CFG: LlmConfig = {
  baseUrl: "http://host.docker.internal:11434/v1",
  apiKey: "ollama",
  model: "commskills-turbo",
  timeoutMs: 30000,
};

const OPENROUTER_FREE_CFG: LlmConfig = {
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: "test-key-not-a-real-secret",
  model: "nvidia/nemotron-3.5-lightning:free",
  timeoutMs: 30000,
};

const PARAMS: ChatJsonParams = {
  system: "You are a grammar coach.",
  messages: [{ role: "user", content: "Check grammar." }],
  maxTokens: 700,
  temperature: 0,
};

const PAYLOAD = {
  corrected: "I went to school yesterday.",
  score: 90,
  improvements: ['Changed "goed" to "went".'],
  explanation: "Use the past tense 'went' with 'yesterday'.",
};

function completionResponse(content: string, model: string): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
    ],
  });
}

/** Runs a real chatJson() call against a local mock OpenAI-compatible HTTP server. */
async function withMockLlm(
  reply: (body: any) => string,
  run: (ctx: { baseUrl: string; requests: any[] }) => Promise<void>,
  options: { clearCache?: boolean } = {},
): Promise<void> {
  if (options.clearCache !== false) clearLlmResponseCache();
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const body = JSON.parse(data);
      requests.push(body);
      res.setHeader("Content-Type", "application/json");
      res.end(reply(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const prev = {
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_CHAT_MODEL: process.env.LLM_CHAT_MODEL,
  };
  process.env.LLM_BASE_URL = baseUrl;
  process.env.LLM_API_KEY = "test-key";
  process.env.LLM_CHAT_MODEL = "commskills-turbo";
  try {
    await run({ baseUrl, requests });
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    if (options.clearCache !== false) clearLlmResponseCache();
  }
}

test("provider request construction: exactly one system message, Ollama gets response_format and keep_alive", () => {
  assert.equal(isOllamaEndpoint(OLLAMA_CFG.baseUrl), true);
  const messages = buildChatJsonMessages(PARAMS);
  const body = buildChatJsonRequestBody(OLLAMA_CFG, PARAMS, messages);

  const systemMessages = messages.filter((m) => m.role === "system");
  assert.equal(systemMessages.length, 1);
  assert.equal(systemMessages[0].content.includes("You are a grammar coach."), true);
  assert.equal(systemMessages[0].content.includes(JSON_OUTPUT_INSTRUCTION), true);
  assert.equal((body.messages as any[]).filter((m) => m.role === "system").length, 1);

  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.keep_alive, -1);
  assert.equal("reasoning" in body, false);
  assert.equal(body.model, "commskills-turbo");
  assert.equal(body.max_completion_tokens, 700);
  assert.equal(body.temperature, 0);
});

test("provider request construction: OpenRouter free model gets neither response_format nor keep_alive", () => {
  assert.equal(isOllamaEndpoint(OPENROUTER_FREE_CFG.baseUrl), false);
  const messages = buildChatJsonMessages(PARAMS);
  const body = buildChatJsonRequestBody(OPENROUTER_FREE_CFG, PARAMS, messages);

  assert.equal("response_format" in body, false);
  assert.equal("keep_alive" in body, false);
  assert.deepEqual(body.reasoning, { effort: "none" });
  assert.equal(body.model, "nvidia/nemotron-3.5-lightning:free");
  assert.equal((body.messages as any[]).filter((m) => m.role === "system").length, 1);
  assert.equal((body.messages as any[])[0].content.includes(JSON_OUTPUT_INSTRUCTION), true);
});

test("buildChatJsonMessages: does not duplicate system instructions", () => {
  const messages = buildChatJsonMessages({
    system: "System A",
    messages: [
      { role: "system", content: "System B" },
      { role: "user", content: "Hello" },
    ],
  });
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  assert.equal(messages[0].content, `System A\n\nSystem B\n\n${JSON_OUTPUT_INSTRUCTION}`);
  assert.deepEqual(messages.slice(1), [{ role: "user", content: "Hello" }]);
});

test("parseJsonLoose: direct valid JSON", () => {
  assert.deepEqual(parseJsonLoose(JSON.stringify(PAYLOAD)), PAYLOAD);
});

test("parseJsonLoose: JSON inside Markdown fences", () => {
  assert.deepEqual(parseJsonLoose("```json\n" + JSON.stringify(PAYLOAD) + "\n```"), PAYLOAD);
  assert.deepEqual(
    parseJsonLoose("Here is the result:\n```\n" + JSON.stringify(PAYLOAD) + "\n```"),
    PAYLOAD,
  );
});

test("parseJsonLoose: JSON surrounded by explanatory text", () => {
  assert.deepEqual(
    parseJsonLoose("Sure! Here is the result:\n" + JSON.stringify(PAYLOAD) + "\nHope this helps."),
    PAYLOAD,
  );
});

test("parseJsonLoose: strips <think> reasoning blocks before JSON extraction", () => {
  assert.deepEqual(
    parseJsonLoose("<think>Considering grammar rules...</think>\n" + JSON.stringify(PAYLOAD)),
    PAYLOAD,
  );
});

test("parseJsonLoose: plain-text response with no JSON throws LlmInvalidJsonError", () => {
  assert.throws(() => parseJsonLoose("Fix: use went instead of goed."), LlmInvalidJsonError);
});

test("parseJsonLoose: malformed JSON throws LlmInvalidJsonError", () => {
  assert.throws(
    () => parseJsonLoose('{"corrected": "I went.", "score": }'),
    LlmInvalidJsonError,
  );
});

test("chatJson: sends response_format to local endpoint and parses fenced JSON", async () => {
  await withMockLlm(
    (body) => completionResponse("```json\n" + JSON.stringify(PAYLOAD) + "\n```", body.model),
    async ({ baseUrl, requests }) => {
      assert.ok(getLlmConfig().baseUrl.startsWith(baseUrl));
      const result = await chatJson(PARAMS);
      assert.deepEqual(result, PAYLOAD);
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].response_format, { type: "json_object" });
      assert.equal(requests[0].keep_alive, -1);
      assert.equal(requests[0].messages.filter((m: any) => m.role === "system").length, 1);
    },
  );
});

test("chatJson: plain-text response throws LlmInvalidJsonError (cache-isolated, no fabricated JSON)", async () => {
  await withMockLlm(
    (body) => completionResponse("Fix: use went instead of goed.", body.model),
    async () => {
      await assert.rejects(() => chatJson(PARAMS), LlmInvalidJsonError);
    },
  );
});

test("response cache key includes baseUrl (no cross-endpoint cache reuse)", async () => {
  const sharedParams: ChatJsonParams = {
    messages: [{ role: "user", content: "Check grammar." }],
  };
  await withMockLlm(
    (body) => completionResponse(JSON.stringify({ value: "first" }), body.model),
    async () => {
      assert.deepEqual(await chatJson(sharedParams), { value: "first" });
      await withMockLlm(
        (body) => completionResponse(JSON.stringify({ value: "second" }), body.model),
        async () => {
          assert.deepEqual(await chatJson(sharedParams), { value: "second" });
        },
        { clearCache: false },
      );
    },
  );
});
