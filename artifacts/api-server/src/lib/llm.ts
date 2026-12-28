import { OpenAI } from "openai";

/**
 * Local LLM adapter.
 *
 * Talks ONLY to an OpenAI-compatible server (Ollama by default) reached via
 * LLM_BASE_URL. Configuration is read lazily so importing this module never
 * throws when the local model server is down; callers receive an explicit
 * LlmUnavailableError instead, and there is no cloud fallback.
 */

export class LlmUnavailableError extends Error {
  kind: "unavailable" = "unavailable";
  constructor(message: string) {
    super(message);
    this.name = "LlmUnavailableError";
  }
}

/** Thrown when model output cannot be parsed into one JSON object or fails validation. */
export class LlmInvalidJsonError extends Error {
  kind: "invalid-json" = "invalid-json";
  constructor(message = "Model did not return a valid JSON object") {
    super(message);
    this.name = "LlmInvalidJsonError";
  }
}

const SAFE_LOG_ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "SyntaxError"]);

/** Fixed diagnostic fields for logs — never includes provider messages, response content, keys, or user text. */
export function safeErrorForLog(err: unknown): { name: string; message: string } {
  if (err instanceof LlmUnavailableError) {
    return { name: "LlmUnavailableError", message: "LLM provider unavailable" };
  }
  if (err instanceof LlmInvalidJsonError) {
    return { name: "LlmInvalidJsonError", message: "Model did not return valid structured output" };
  }
  return {
    name: err instanceof Error && SAFE_LOG_ERROR_NAMES.has(err.name) ? err.name : "UnknownError",
    message: "Unexpected error",
  };
}

/** Appended to the single system message so both providers are told to emit one JSON object. */
export const JSON_OUTPUT_INSTRUCTION =
  "Respond with exactly one valid JSON object. Do not use Markdown code fences and do not include any text before or after the JSON object.";

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

/**
 * Ollama keeps a model in memory for a short period after the last request,
 * which makes the first request after an idle spell painfully slow on CPU.
 * We ask Ollama to pin the configured model indefinitely and warm it at boot.
 */
const KEEP_MODEL_LOADED = -1;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getLlmConfig(): LlmConfig {
  return {
    baseUrl: process.env.LLM_BASE_URL ?? "http://host.docker.internal:11434/v1",
    apiKey: process.env.LLM_API_KEY ?? "ollama",
    model: process.env.LLM_CHAT_MODEL ?? "commskills-turbo",
    // Small local model + pinned context means requests finish in seconds.
    timeoutMs: envNumber("LLM_REQUEST_TIMEOUT_MS", 120000),
  };
}

/** Ollama-specific keep_alive must not be sent to cloud OpenAI-compatible APIs. */
function isOllamaBaseUrl(baseUrl: string): boolean {
  return /127\.0\.0\.1|localhost|host\.docker\.internal|:11434|ollama/i.test(baseUrl);
}

function ollamaOnlyOptions(): Record<string, unknown> {
  return isOllamaBaseUrl(getLlmConfig().baseUrl) ? { keep_alive: KEEP_MODEL_LOADED } : {};
}

let cached: { client: OpenAI; key: string } | null = null;

export function getLlmClient(): OpenAI {
  const cfg = getLlmConfig();
  const key = `${cfg.baseUrl}|${cfg.apiKey}|${cfg.timeoutMs}`;
  if (!cached || cached.key !== key) {
    cached = {
      client: new OpenAI({ baseURL: cfg.baseUrl, apiKey: cfg.apiKey, timeout: cfg.timeoutMs }),
      key,
    };
  }
  return cached.client;
}

const OLLAMA_HOST_NAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "host.docker.internal",
  "ollama",
]);

/** Explicit local Ollama endpoint check; OpenRouter and other remote hosts return false. */
export function isOllamaEndpoint(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      OLLAMA_HOST_NAMES.has(hostname) ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local")
    );
  } catch {
    return false;
  }
}

/** True for OpenRouter's OpenAI-compatible endpoint (including the configured free model). */
export function isOpenRouterEndpoint(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

/** Combines all system instructions + JSON_OUTPUT_INSTRUCTION into exactly one system message. */
export function buildChatJsonMessages(params: ChatJsonParams): ChatMessage[] {
  const systemParts: string[] = [];
  if (params.system) systemParts.push(params.system);
  for (const m of params.messages) {
    if (m.role === "system" && m.content) systemParts.push(m.content);
  }
  systemParts.push(JSON_OUTPUT_INSTRUCTION);
  return [
    { role: "system", content: systemParts.join("\n\n") },
    ...params.messages.filter((m) => m.role !== "system"),
  ];
}

/** Request construction: Ollama-only fields are sent only to explicit Ollama endpoints. */
export function buildChatJsonRequestBody(
  cfg: LlmConfig,
  params: ChatJsonParams,
  messages: ChatMessage[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    max_completion_tokens: params.maxTokens ?? 4096,
    temperature: params.temperature ?? 0.7,
    messages,
  };
  if (isOllamaEndpoint(cfg.baseUrl)) {
    body.response_format = { type: "json_object" };
    body.keep_alive = KEEP_MODEL_LOADED;
  } else if (isOpenRouterEndpoint(cfg.baseUrl)) {
    // Nemotron 3.5 Lightning is a reasoning model without response_format
    // support: thinking tokens share max_completion_tokens with visible output
    // and can consume the entire budget, leaving empty content. Its metadata
    // reports reasoning.mandatory = false, so effort "none" disables thinking.
    body.reasoning = { effort: "none" };
  }
  return body;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatJsonParams {
  system?: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

interface SchemaLike<T> {
  safeParse(data: unknown): { success: boolean; data?: T };
}

// Short-lived cache for identical analysis/lookup prompts. Repeat submissions
// and double-clicks return instantly instead of re-running the CPU model.
const RESPONSE_CACHE_TTL_MS = 5 * 60 * 1000;
const RESPONSE_CACHE_MAX = 200;
const responseCache = new Map<string, { value: unknown; expires: number }>();

function cacheKey(cfg: LlmConfig, params: ChatJsonParams): string {
  return JSON.stringify([
    cfg.baseUrl,
    cfg.model,
    params.system ?? "",
    params.messages,
    params.maxTokens ?? 4096,
    params.temperature ?? 0.7,
  ]);
}

function isUnavailable(err: any): boolean {
  return (
    err?.code === "ECONNREFUSED" ||
    err?.code === "ENOTFOUND" ||
    err?.kind === "unavailable" ||
    /fetch failed|connection refused|ENOTFOUND|ECONNREFUSED/i.test(err?.message ?? "")
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseObject(candidate: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(candidate);
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** Brace-balanced top-level object candidates, ignoring braces inside JSON strings. */
function candidateJsonObjects(raw: string): string[] {
  const candidates: string[] = [];
  for (let start = 0; start < raw.length; start++) {
    if (raw[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          candidates.push(raw.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

/**
 * Extracts one JSON object from direct JSON, Markdown code fences, or
 * brace-balanced JSON inside surrounding text. Plain text with no JSON object
 * is NEVER converted; callers receive LlmInvalidJsonError instead.
 */
export function parseJsonLoose(raw: string): Record<string, unknown> {
  // Some reasoning providers still emit <think>...</think> blocks around the answer.
  const cleaned = (raw ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!cleaned) {
    throw new LlmInvalidJsonError("Model returned empty output");
  }
  const trimmed = cleaned;

  const direct = tryParseObject(trimmed);
  if (direct) return direct;

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const parsed = tryParseObject(fenceMatch[1].trim());
    if (parsed) return parsed;
  }

  for (const candidate of candidateJsonObjects(trimmed)) {
    const parsed = tryParseObject(candidate);
    if (parsed) return parsed;
  }

  throw new LlmInvalidJsonError("Model did not return a valid JSON object");
}

/** Lets tests isolate response-cache entries between cases. */
export function clearLlmResponseCache(): void {
  responseCache.clear();
}

/**
 * Single-shot JSON completion. Extracts JSON from the response, then (if a
 * schema is supplied) validates it. Returns the parsed value.
 */
export async function chatJson<T = any>(
  params: ChatJsonParams,
  schema?: SchemaLike<T>,
): Promise<T> {
  const cfg = getLlmConfig();
  const client = getLlmClient();
  const key = cacheKey(cfg, params);

  const cached = responseCache.get(key);
  if (cached) {
    if (cached.expires > Date.now()) {
      cached.expires = Date.now() + RESPONSE_CACHE_TTL_MS;
      return cached.value as T;
    }
    responseCache.delete(key);
  }

  const messages = buildChatJsonMessages(params);

  try {
    const body = buildChatJsonRequestBody(cfg, params, messages);
    const completion = await client.chat.completions.create(body as any, {
      signal: params.signal,
    });

    const raw = completion.choices[0]?.message?.content ?? "";
    const parsed = parseJsonLoose(raw);

    let result: T;
    if (schema) {
      const validated = schema.safeParse(parsed);
      if (!validated.success || validated.data === undefined) {
        throw new LlmInvalidJsonError("Model JSON failed schema validation");
      }
      result = validated.data;
    } else {
      result = parsed as T;
    }

    if (responseCache.size >= RESPONSE_CACHE_MAX) {
      const oldest = responseCache.keys().next().value;
      if (oldest !== undefined) responseCache.delete(oldest);
    }
    responseCache.set(key, {
      value: result,
      expires: Date.now() + RESPONSE_CACHE_TTL_MS,
    });
    return result;
  } catch (err) {
    if (isUnavailable(err)) {
      throw new LlmUnavailableError("LLM provider unavailable. Check the configured endpoint.");
    }
    throw err;
  }
}

export interface StreamChatParams {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  onContent: (delta: string) => void;
}

/** Streaming text completion, emitting incremental content deltas. */
export async function streamChat(params: StreamChatParams): Promise<void> {
  const cfg = getLlmConfig();
  const client = getLlmClient();

  try {
    const stream = await client.chat.completions.create(
      {
        model: cfg.model,
        max_completion_tokens: params.maxTokens ?? 4096,
        temperature: params.temperature ?? 0.7,
        messages: params.messages as any,
        stream: true,
        ...(isOllamaEndpoint(cfg.baseUrl) ? { keep_alive: KEEP_MODEL_LOADED } : {}),
      } as any,
      { signal: params.signal },
    );

    for await (const chunk of stream as any) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) params.onContent(content);
    }
  } catch (err) {
    if (isUnavailable(err)) {
      throw new LlmUnavailableError("LLM provider unavailable. Check the configured endpoint.");
    }
    throw err;
  }
}

export interface LlmStatus {
  ok: boolean;
  model: string;
  baseUrl: string;
  error?: string;
}

export async function getLlmStatus(): Promise<LlmStatus> {
  const cfg = getLlmConfig();
  try {
    // Health checks must not inherit the (much longer) generation timeout.
    const client = new OpenAI({
      baseURL: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeout: 2000,
      maxRetries: 0,
    });
    const models = await client.models.list();
    const hasModel = models.data.some(
      (m: any) => m.id === cfg.model || m.id === `${cfg.model}:latest`,
    );
    return {
      ok: hasModel,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      error: hasModel
        ? undefined
        : `Model "${cfg.model}" not found in Ollama. Available: ${models.data
            .map((m: any) => m.id)
            .join(", ")}`,
    };
  } catch {
    // Some cloud providers do not implement /models; fall back to a tiny
    // completion probe so health reflects whether generation actually works.
    try {
      const probe = new OpenAI({
        baseURL: cfg.baseUrl,
        apiKey: cfg.apiKey,
        timeout: 8000,
        maxRetries: 0,
      });
      await probe.chat.completions.create({
        model: cfg.model,
        messages: [{ role: "user", content: "ping" }],
        max_completion_tokens: 1,
        ...ollamaOnlyOptions(),
      } as any);
      return { ok: true, model: cfg.model, baseUrl: cfg.baseUrl };
    } catch (probeErr: any) {
      return {
        ok: false,
        model: cfg.model,
        baseUrl: cfg.baseUrl,
        error: `Cannot reach LLM provider: ${probeErr?.message ?? probeErr}`,
      };
    }
  }
}

/**
 * Ask Ollama to load and pin the configured model at startup so the first real
 * user request never pays the cold-load cost.
 */
export async function warmLlm(): Promise<void> {
  const cfg = getLlmConfig();
  // Ollama-only warm-up: skip entirely for OpenRouter.
  if (!isOllamaEndpoint(cfg.baseUrl)) return;
  try {
    const client = new OpenAI({
      baseURL: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeout: 30000,
      maxRetries: 0,
    });
    await client.chat.completions.create({
      model: cfg.model,
      messages: [{ role: "user", content: "ok" }],
      max_completion_tokens: 1,
      keep_alive: KEEP_MODEL_LOADED,
    } as any);
  } catch {
    // Ollama may be starting separately; requests will still work once it is up.
  }
}
