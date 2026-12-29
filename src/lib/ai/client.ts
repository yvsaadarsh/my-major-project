/**
 * Google Gemini SDK wrapper — the only place in the codebase that talks to a model.
 *
 * Deliberately a leaf module: no Prisma, no React, no tenant logic, no domain
 * imports. Callers hand it two strings and get text back. That keeps tenant
 * scoping and authorization where they belong (the guard + query layers) and
 * makes this file trivial to reason about.
 *
 * SERVER ONLY. `GEMINI_API_KEY` has no `NEXT_PUBLIC_` prefix, so importing this
 * from a Client Component fails at build rather than shipping a key — but do not
 * rely on that as the safety net. Call it from route handlers, server actions or
 * server components. The CSP (`connect-src 'self'`) assumes the browser never
 * reaches generativelanguage.googleapis.com; keep it that way.
 *
 * ## Reliability
 *
 * Requests use the SDK's bounded timeout and retry options:
 *   - `httpOptions.timeout` caps each request (env `GEMINI_TIMEOUT_MS`).
 *   - `httpOptions.retryOptions` retries ONLY transient failures (timeout 408,
 *     transient 5xx; never quota 429) a small, bounded number of times with the
 *     SDK's exponential backoff. Malformed (400) and auth/permission (401/403)
 *     failures are never retried. Streaming disables retries so a partially
 *     emitted response is never duplicated. Before any text is emitted, a
 *     transient 5xx may use one buffered quality-model request (no SDK retry).
 */

import { GoogleGenAI, ApiError, ThinkingLevel } from "@google/genai";

/**
 * The model for output a human reads as prose — narratives, retrospectives,
 * forecasts. Defaults to Gemini 3.8 Flash (fast and capable, supports streaming);
 * override via `GEMINI_QUALITY_MODEL` (e.g. a Pro model) for a higher-tier model.
 */
export const QUALITY_MODEL = process.env.GEMINI_QUALITY_MODEL?.trim() || "gemini-3.8-flash";

/**
 * A Flash model for short, structured, or high-volume work — JSON extraction,
 * one-line notifications. Fast enough to sit in a request path.
 * Overridable via `GEMINI_FAST_MODEL`.
 */
export const FAST_MODEL = process.env.GEMINI_FAST_MODEL?.trim() || "gemini-3.8-flash";

// Thinking tokens share this budget on current Gemini models. Keep legacy
// defaults, but allow a bounded environment override for the selected model.
const QUALITY_MAX_TOKENS = Math.min(positiveIntEnv("GEMINI_QUALITY_MAX_TOKENS", 1024), 8192);
const FAST_MAX_TOKENS = Math.min(positiveIntEnv("GEMINI_FAST_MAX_TOKENS", 512), 8192);

/** Only opt-in simulation calls use the lowest supported reasoning level.
 * The deterministic engine does the actual analysis, so spending the default
 * medium/high reasoning budget on classification or prose adds latency.
 * Leave unknown models and all other callers on their original settings. */
function simulationThinking(model: string) {
  if (["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3-flash-preview"].includes(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
  }
  if (["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.1-pro-preview", "gemini-3-pro-preview"].includes(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  }
  return {};
}

function positiveIntEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : fallback;
}

/** Per-request timeout in milliseconds. Bounded; env-overridable. */
export const REQUEST_TIMEOUT_MS = Math.min(positiveIntEnv("GEMINI_TIMEOUT_MS", 30_000), 120_000);

/**
 * Total attempts for a non-streaming call, INCLUDING the original (so 3 means
 * up to 2 retries). Hard-capped at 5 so a misconfigured env can never make the
 * client retry a slow endpoint into a pile-up.
 */
export const RETRY_ATTEMPTS = Math.min(positiveIntEnv("GEMINI_RETRY_ATTEMPTS", 3), 5);

/**
 * The ONLY statuses worth retrying: request timeout and transient
 * server errors. Deliberately excludes 400 (malformed — a retry repeats the
 * same bad request), 401/403 (auth/permission), and 429 (quota needs recovery).
 */
export const RETRYABLE_STATUS_CODES = [408, 500, 502, 503, 504];

/**
 * Cached across calls so we reuse the underlying connection pool. Built lazily:
 * constructing at module scope would throw during `next build`, which imports
 * every module without a runtime environment.
 */
type ClientFactory = () => GoogleGenAI;
let clientFactory: ClientFactory | null = null;
let cachedClient: GoogleGenAI | null = null;

function defaultFactory(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error(
      "GEMINI_API_KEY is not set. AI features require it — copy .env.example " +
        "to .env and add a key from https://aistudio.google.com/apikey",
    );
  }
  return new GoogleGenAI({ apiKey });
}

function getClient(): GoogleGenAI {
  if (cachedClient) return cachedClient;
  cachedClient = (clientFactory ?? defaultFactory)();
  return cachedClient;
}

/**
 * Test seam ONLY. Injects a fake client (and clears the cache) so the retry,
 * timeout, config and error-normalization behaviour can be exercised without a
 * network or a real key. Pass `null` to restore the real factory.
 */
export function __setClientFactoryForTests(factory: ClientFactory | null): void {
  clientFactory = factory;
  cachedClient = null;
}

/**
 * The shared HTTP policy: bounded timeout plus the SDK's own transient-only
 * retry. Centralized so both entry points apply one policy and a test can
 * assert it without reaching the network. `retry` is false for streaming, where
 * a retried request could duplicate already-emitted text.
 */
export function buildHttpOptions(retry: boolean): {
  timeout: number;
  retryOptions: { attempts: number; httpStatusCodes: number[] };
} {
  return {
    timeout: REQUEST_TIMEOUT_MS,
    retryOptions: {
      // attempts === 1 means "no retries" per the SDK contract.
      attempts: retry ? RETRY_ATTEMPTS : 1,
      httpStatusCodes: RETRYABLE_STATUS_CODES,
    },
  };
}

// Only wrapper-created errors can expose these fixed completion categories.
class IncompleteCompletionError extends Error {
  readonly diagnostic: string;
  constructor(reason: unknown) {
    super("Gemini completion incomplete");
    this.diagnostic = reason === "MAX_TOKENS" ? "MAX_TOKENS" :
      reason === "SAFETY" ? "SAFETY" :
      reason === undefined ? "missing finish reason" : "other non-STOP reason";
  }
}

/** Fixed diagnostic categories only: never retain provider response text,
 * configuration, request content or nested causes in errors/logs. */
export function toCleanError(error: unknown, operation: string): Error {
  let category = "AI request failed.";
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) category = "Provider rejected the API key or permission.";
    else if (error.status === 408) category = "Provider request timed out (HTTP 408).";
    else if (error.status === 504) category = "Provider gateway timeout (HTTP 504); retryable after recovery.";
    else if (error.status === 429) category = "Provider rate limited the request (429). No quota retry performed.";
    else if (error.status >= 500 && error.status <= 599) category = `Provider service error (HTTP ${error.status}); retryable after recovery.`;
    else category = "Provider rejected the request.";
  } else if (error instanceof IncompleteCompletionError) {
    category = `Gemini completion incomplete (${error.diagnostic}).`;
  } else if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError" || /timed? ?out|deadline|abort/i.test(error.message)) category = "AI request timed out or was cancelled.";
    else if (error.name === "TypeError" || /fetch failed|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(error.message)) category = "Could not reach the AI provider.";
  }
  // Operation names come from this module, never from provider output.
  return new Error(`${operation} failed: ${category}`);
}

/**
 * Stream a high-quality completion, yielding text as it arrives.
 *
 * Each provider attempt is bounded by `REQUEST_TIMEOUT_MS`. Streaming and its
 * optional one-shot buffered fallback both disable SDK retries. Only an explicit
 * transient 5xx before meaningful text is emitted can trigger the fallback.
 * Pass `options.signal` to cancel —
 * abandoning iteration returns the SDK iterator. Provider cancellation and
 * billing cessation are not guaranteed by that local cleanup.
 *
 * Errors surface on the first `next()` that hits them, so wrap the `for await`,
 * not just the call that creates the iterable.
 */
export async function* streamQuality(
  systemPrompt: string,
  userPrompt: string,
  options?: { signal?: AbortSignal; simulationNarration?: boolean },
): AsyncIterable<string> {
  // Simulation narration is returned inside a JSON object over the same
  // streaming profile proven by the interpretation call. Buffer fully before
  // yielding the validated prose; other quality callers are unchanged.
  if (options?.simulationNarration) {
    const startedAt = performance.now();
    try {
      options.signal?.throwIfAborted();
      const client = getClient();
      const config = {
        systemInstruction: systemPrompt,
        maxOutputTokens: Math.min(QUALITY_MAX_TOKENS, 2048),
        ...simulationThinking(QUALITY_MODEL),
        responseMimeType: "application/json",
        httpOptions: buildHttpOptions(false),
        ...(options.signal ? { abortSignal: options.signal } : {}),
      };
      let raw = "";
      let completed = false;
      let firstTextMs: number | undefined;
      let transport = "streaming";
      try {
        const stream = await client.models.generateContentStream({
          model: QUALITY_MODEL,
          contents: userPrompt,
          config,
        });
        for await (const chunk of stream) {
          options.signal?.throwIfAborted();
          const reason = chunk.candidates?.[0]?.finishReason;
          if (reason && reason !== "STOP") throw new IncompleteCompletionError(reason);
          if (reason === "STOP") completed = true;
          if (chunk.text) {
            if (firstTextMs === undefined && chunk.text.trim()) firstTextMs = Math.round(performance.now() - startedAt);
            raw += chunk.text;
          }
        }
      } catch (error) {
        // Unlike general streamQuality callers, simulation narration never
        // yields any partial prose: the whole JSON is buffered and validated.
        // Discard incomplete internal bytes on an explicit transient 5xx; one
        // alternate completion cannot duplicate user-visible output. A STOP,
        // cancellation, quota/auth failure or exhausted budget still forbids it.
        const remaining = Math.floor(REQUEST_TIMEOUT_MS - (performance.now() - startedAt));
        const status = error instanceof ApiError ? error.status : undefined;
        const recoverable = !completed && !options.signal?.aborted && remaining > 0 &&
          status !== undefined && [500, 502, 503, 504].includes(status);
        console.info(`[gemini] simulation narration stream failure status=${status ?? "unknown"} partial=${raw.trim().length > 0} completed=${completed} cancelled=${options.signal?.aborted === true} recovery=${recoverable}`);
        if (!recoverable) throw error;
        console.info(`[gemini] simulation narration streaming HTTP ${status}; discarding internal buffer and attempting one buffered JSON completion.`);
        raw = "";
        options.signal?.throwIfAborted();
        const result = await client.models.generateContent({
          model: QUALITY_MODEL,
          contents: userPrompt,
          config: { ...config, httpOptions: { ...config.httpOptions, timeout: Math.min(remaining, 20_000) } },
        });
        options.signal?.throwIfAborted();
        if (result.candidates?.[0]?.finishReason !== "STOP") {
          throw new IncompleteCompletionError(result.candidates?.[0]?.finishReason);
        }
        raw = result.text ?? "";
        completed = true;
        transport = "buffered";
      }
      options.signal?.throwIfAborted();
      if (!completed) throw new IncompleteCompletionError(undefined);
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !("narration" in parsed) ||
          typeof parsed.narration !== "string" || !parsed.narration.trim() ||
          parsed.narration.length > 8000) throw new Error("Invalid simulation narration");
      console.info(`[gemini] simulation ${transport} narration completed elapsedMs=${Math.round(performance.now() - startedAt)} firstTextMs=${firstTextMs ?? -1}`);
      yield parsed.narration.trim();
      return;
    } catch (error) {
      const clean = toCleanError(error, "simulationNarration");
      console.error(`[gemini] ${clean.message} elapsedMs=${Math.round(performance.now() - startedAt)} timeoutMs=${REQUEST_TIMEOUT_MS} cancelled=${options.signal?.aborted === true}`);
      throw clean;
    }
  }
  let meaningful = false;
  try {
    options?.signal?.throwIfAborted();
    const client = getClient();
    const stream = await client.models.generateContentStream({
      model: QUALITY_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: systemPrompt,
        maxOutputTokens: QUALITY_MAX_TOKENS,
        httpOptions: buildHttpOptions(false),
        ...(options?.signal ? { abortSignal: options.signal } : {}),
      },
    });

    let completed = false;
    let pendingWhitespace = "";
    for await (const chunk of stream) {
      const reason = chunk.candidates?.[0]?.finishReason;
      if (reason && reason !== "STOP") {
        throw new IncompleteCompletionError(reason);
      }
      if (reason === "STOP") completed = true;
      const text = chunk.text;
      if (text) {
        if (!meaningful && !text.trim()) pendingWhitespace += text;
        else { meaningful = true; yield pendingWhitespace + text; pendingWhitespace = ""; }
      }
    }
    if (!meaningful) throw new Error("Empty AI response.");
    if (!completed) throw new Error("Gemini stream ended without a completion marker.");
  } catch (error) {
    // A fallback is a second provider request, not a retry loop. Never restart
    // after yielding prose, on quota/auth/malformed errors, or after cancellation.
    if (meaningful || options?.signal?.aborted ||
        !(error instanceof ApiError) ||
        ![500, 502, 503, 504].includes(error.status)) {
      throw toCleanError(error, "streamQuality");
    }

    console.info(`[gemini] Streaming HTTP ${error.status} before output; attempting one buffered quality completion.`);
    try {
      options?.signal?.throwIfAborted();
      const result = await getClient().models.generateContent({
        model: QUALITY_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction: systemPrompt,
          maxOutputTokens: QUALITY_MAX_TOKENS,
          httpOptions: buildHttpOptions(false),
          ...(options?.signal ? { abortSignal: options.signal } : {}),
        },
      });
      options?.signal?.throwIfAborted();
      if (result.candidates?.[0]?.finishReason !== "STOP") {
        throw new IncompleteCompletionError(result.candidates?.[0]?.finishReason);
      }
      const text = result.text;
      if (!text?.trim()) throw new Error("Empty AI response.");
      console.info("[gemini] Buffered quality completion succeeded.");
      yield text;
    } catch (fallbackError) {
      throw toCleanError(fallbackError, "streamQuality");
    }
  }
}

/**
 * Run a fast completion and return the whole text.
 *
 * Bounded by `REQUEST_TIMEOUT_MS` and retried (transient failures only) up to
 * `RETRY_ATTEMPTS` by the SDK. Returns the response text, trimmed; returns `""`
 * if the model produced no text, which is a real outcome worth handling rather
 * than an error. Pass `options.signal` to cancel.
 */
export async function callFast(
  systemPrompt: string,
  userPrompt: string,
  options?: { signal?: AbortSignal; simulationInterpretation?: boolean },
): Promise<string> {
  const startedAt = performance.now();
  try {
    options?.signal?.throwIfAborted();
    const client = getClient();
    if (options?.simulationInterpretation) {
      // Buffered generation for this particular scenario repeatedly returned
      // provider HTTP 504. Use the proven streaming transport instead, but
      // buffer locally and accept only a complete JSON candidate. No retries
      // or transport fallback: never spend quota after an upstream failure.
      const stream = await client.models.generateContentStream({
        model: FAST_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction: systemPrompt,
          maxOutputTokens: Math.min(FAST_MAX_TOKENS, 2048),
          ...simulationThinking(FAST_MODEL),
          responseMimeType: "application/json",
          httpOptions: buildHttpOptions(false),
          ...(options.signal ? { abortSignal: options.signal } : {}),
        },
      });
      let text = "";
      let completed = false;
      let firstTextMs: number | undefined;
      let usage: { promptTokenCount?: number; thoughtsTokenCount?: number; candidatesTokenCount?: number } | undefined;
      for await (const chunk of stream) {
        options.signal?.throwIfAborted();
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        const reason = chunk.candidates?.[0]?.finishReason;
        if (reason && reason !== "STOP") throw new IncompleteCompletionError(reason);
        if (reason === "STOP") completed = true;
        const part = chunk.text;
        if (part) {
          if (firstTextMs === undefined && part.trim()) firstTextMs = Math.round(performance.now() - startedAt);
          text += part;
        }
      }
      options.signal?.throwIfAborted();
      if (!completed) throw new IncompleteCompletionError(undefined);
      console.info(`[gemini] simulation streaming interpretation completed elapsedMs=${Math.round(performance.now() - startedAt)} firstTextMs=${firstTextMs ?? -1} inputTokens=${usage?.promptTokenCount ?? -1} thoughtTokens=${usage?.thoughtsTokenCount ?? -1} outputTokens=${usage?.candidatesTokenCount ?? -1}`);
      return text.trim();
    }
    const response = await client.models.generateContent({
      model: FAST_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: systemPrompt,
        maxOutputTokens: FAST_MAX_TOKENS,
        httpOptions: buildHttpOptions(true),
        ...(options?.signal ? { abortSignal: options.signal } : {}),
      },
    });

    const reason = response.candidates?.[0]?.finishReason;
    if (reason !== "STOP") {
      throw new IncompleteCompletionError(reason);
    }
    console.info(`[gemini] callFast completed elapsedMs=${Math.round(performance.now() - startedAt)} timeoutMs=${REQUEST_TIMEOUT_MS}`);
    return (response.text ?? "").trim();
  } catch (error) {
    const clean = toCleanError(error, "callFast");
    // Only the wrapper's fixed category and numeric elapsed/timeout values.
    console.error(`[gemini] ${clean.message} elapsedMs=${Math.round(performance.now() - startedAt)} timeoutMs=${REQUEST_TIMEOUT_MS} cancelled=${options?.signal?.aborted === true}`);
    throw clean;
  }
}

/**
 * Whether a key is configured. Lets a caller degrade gracefully — hide an AI
 * panel, skip an enrichment step — instead of throwing on a missing key.
 */
export function isAiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY;
  return typeof apiKey === "string" && apiKey.trim().length > 0;
}

