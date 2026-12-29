/**
 * Unit tests for the REAL Gemini client wrapper (`@/lib/ai/client`), run with
 * the normal tsconfig so `@/lib/ai/client` resolves to the real module — NOT
 * the `scripts/doubles/ai-client.ts` double that `npm run test:ai` substitutes.
 *
 * These exercise the reliability and safety surface WITHOUT a network or a real
 * key, by injecting a fake GoogleGenAI through the client's test seam:
 *   - the request config carries the bounded timeout and the transient-only
 *     retry policy (and streaming disables retries);
 *   - transient vs auth vs timeout vs network errors are normalized correctly;
 *   - a configured API key is never echoed into an error message;
 *   - streaming yields text and surfaces a mid-stream failure as a clean error.
 *
 * The retry/backoff MECHANISM itself is the SDK's own tested HTTP layer; we
 * assert that we CONFIGURE it correctly (attempts bounded, only transient codes,
 * no retries while streaming), not that the SDK's loop works.
 *
 * Run:  npm run test:ai:client
 */
import { ApiError, GoogleGenAI } from "@google/genai";
import {
  callFast,
  streamQuality,
  toCleanError,
  buildHttpOptions,
  isAiConfigured,
  __setClientFactoryForTests,
  QUALITY_MODEL,
  FAST_MODEL,
  RETRY_ATTEMPTS,
  RETRYABLE_STATUS_CODES,
  REQUEST_TIMEOUT_MS,
} from "@/lib/ai/client";

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** A fake client that records the args it was called with and returns/throws
 *  whatever the test configures. Shaped like the slice of GoogleGenAI we use. */
type GenArgs = { model: string; contents: unknown; config: Record<string, unknown> };
function fakeClient(opts: {
  onGenerate?: (args: GenArgs) => unknown;
  onStream?: (args: GenArgs) => AsyncIterable<{ text?: string; candidates?: {finishReason: string}[] }>;
}) {
  const calls: { generate: GenArgs[]; stream: GenArgs[] } = { generate: [], stream: [] };
  const client = {
    models: {
      generateContent(args: GenArgs) {
        calls.generate.push(args);
        const r = opts.onGenerate ? opts.onGenerate(args) : { text: "ok", candidates: [{finishReason: "STOP"}] };
        if (r instanceof Error) throw r;
        return r;
      },
      generateContentStream(args: GenArgs) {
        calls.stream.push(args);
        if (!opts.onStream) {
          return (async function* () {
            yield { text: "hello " };
            yield { text: "world", candidates: [{finishReason: "STOP"}] };
          })();
        }
        return opts.onStream(args);
      },
    },
  };
  return { client, calls };
}

async function main() {
  console.log("AI CLIENT — reliability & safety unit tests\n");

  // ── config policy ─────────────────────────────────────────────────────────
  const retryCfg = buildHttpOptions(true);
  const streamCfg = buildHttpOptions(false);
  check("timeout is bounded and positive", REQUEST_TIMEOUT_MS > 0 && REQUEST_TIMEOUT_MS <= 120_000,
    String(REQUEST_TIMEOUT_MS));
  check("retry attempts are small and bounded (<=5, >=1)", RETRY_ATTEMPTS >= 1 && RETRY_ATTEMPTS <= 5,
    String(RETRY_ATTEMPTS));
  check("non-stream config applies the retry attempts", retryCfg.retryOptions.attempts === RETRY_ATTEMPTS);
  check("stream config disables retries (attempts === 1)", streamCfg.retryOptions.attempts === 1);
  check("quota and configuration failures are never retried",
    [408, 503].every((c) => RETRYABLE_STATUS_CODES.includes(c)) &&
      [400, 401, 403, 404, 429].every((c) => !RETRYABLE_STATUS_CODES.includes(c)));
  check("both configs carry the bounded timeout",
    retryCfg.timeout === REQUEST_TIMEOUT_MS && streamCfg.timeout === REQUEST_TIMEOUT_MS);

  // ── callFast: happy path + config wiring ───────────────────────────────────
  {
    const { client, calls } = fakeClient({ onGenerate: () => ({ text: "  trimmed me  ", candidates: [{finishReason: "STOP"}] }) });
    __setClientFactoryForTests(() => client as never);
    const out = await callFast("SYS", "USER");
    check("callFast returns trimmed model text", out === "trimmed me", JSON.stringify(out));
    const arg = calls.generate[0];
    check("callFast uses the FAST model", arg.model === FAST_MODEL, arg?.model);
    check("callFast sends systemInstruction + maxOutputTokens",
      arg.config.systemInstruction === "SYS" && typeof arg.config.maxOutputTokens === "number");
    check("output budget is bounded", Number(arg.config.maxOutputTokens) > 0 && Number(arg.config.maxOutputTokens) <= 8192);
    const http = arg.config.httpOptions as { timeout: number; retryOptions: { attempts: number } };
    check("callFast request carries timeout + retry attempts",
      http.timeout === REQUEST_TIMEOUT_MS && http.retryOptions.attempts === RETRY_ATTEMPTS);
    check("callFast returns '' when the model produced no text",
      (await (async () => {
        const f = fakeClient({ onGenerate: () => ({ text: undefined, candidates: [{finishReason: "STOP"}] }) });
        __setClientFactoryForTests(() => f.client as never);
        return callFast("S", "U");
      })()) === "");
  }

  // The latency profile is opt-in. Other features retain their request config.
  {
    const { client, calls } = fakeClient({});
    __setClientFactoryForTests(() => client as never);
    const interpretation = await callFast("S", "U", { simulationInterpretation: true });
    check("simulation interpretation buffers a complete stream", interpretation === "hello world" && calls.generate.length === 0 && calls.stream.length === 1);
    const cfg = calls.stream[0].config;
    check("simulation interpretation requests JSON", cfg.responseMimeType === "application/json");
    check("simulation interpretation caps output and uses only one attempt",
      Number(cfg.maxOutputTokens) <= 2048 && (cfg.httpOptions as {retryOptions: {attempts: number}}).retryOptions.attempts === 1);
    const expectedLevel = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3-flash-preview"].includes(FAST_MODEL) ? "MINIMAL" : ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.1-pro-preview", "gemini-3-pro-preview"].includes(FAST_MODEL) ? "LOW" : undefined;
    check("simulation interpretation uses supported thinking level", (cfg.thinkingConfig as {thinkingLevel?: string} | undefined)?.thinkingLevel === expectedLevel);
    await callFast("S", "U");
    check("ordinary fast calls have no simulation settings", calls.generate[0].config.thinkingConfig === undefined && calls.generate[0].config.responseMimeType === undefined);
    const narrationClient = fakeClient({onStream: () => (async function* () {
      yield {text: '{"narration":"Health unchanged.'};
      yield {text: ' Safe to proceed."}', candidates:[{finishReason:"STOP"}]};
    })()});
    __setClientFactoryForTests(() => narrationClient.client as never);
    let narration = "";
    for await (const chunk of streamQuality("S", "U", { simulationNarration: true })) narration += chunk;
    check("simulation narration unwraps complete JSON prose", narration === "Health unchanged. Safe to proceed.");
    const expectedQuality = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3-flash-preview"].includes(QUALITY_MODEL) ? "MINIMAL" : ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.1-pro-preview", "gemini-3-pro-preview"].includes(QUALITY_MODEL) ? "LOW" : undefined;
    check("simulation narration uses supported thinking level", (narrationClient.calls.stream[0].config.thinkingConfig as {thinkingLevel?: string} | undefined)?.thinkingLevel === expectedQuality);
    const narrationConfig = narrationClient.calls.stream[0].config;
    check("simulation narration requests bounded JSON with one attempt", narrationConfig.responseMimeType === "application/json" && Number(narrationConfig.maxOutputTokens) <= 2048 && (narrationConfig.httpOptions as {retryOptions:{attempts:number}}).retryOptions.attempts === 1);
    __setClientFactoryForTests(() => client as never);
    for await (const chunk of streamQuality("S", "U")) void chunk;
    check("ordinary quality calls have no simulation settings", calls.stream[1].config.thinkingConfig === undefined && calls.stream[1].config.responseMimeType === undefined);
    const fallback = fakeClient({
      onStream: () => { throw new ApiError({message: "private-sentinel", status: 503}); },
      onGenerate: () => ({text:'{"narration":"Recovered full narration."}', candidates:[{finishReason:"STOP"}]}),
    });
    __setClientFactoryForTests(() => fallback.client as never);
    let recovered = "";
    for await (const part of streamQuality("S", "U",{simulationNarration:true})) recovered += part;
    check("simulation narration HTTP 503 recovers by buffered JSON transport exactly once", recovered === "Recovered full narration." && fallback.calls.stream.length === 1 && fallback.calls.generate.length === 1);
    const bufferedConfig = fallback.calls.generate[0].config;
    const bufferedHttp = bufferedConfig.httpOptions as {timeout:number;retryOptions:{attempts:number}};
    check("simulation buffered fallback retains JSON and thinking policy with bounded timeout, no SDK retries", bufferedConfig.responseMimeType === "application/json" && JSON.stringify(bufferedConfig.thinkingConfig) === JSON.stringify(narrationConfig.thinkingConfig) && bufferedHttp.timeout > 0 && bufferedHttp.timeout <= Math.min(20_000, REQUEST_TIMEOUT_MS) && bufferedHttp.retryOptions.attempts === 1);
    for (const status of [400, 401, 403, 429]) {
      const f = fakeClient({onStream: () => (async function* () {
        yield {text:'{"narration":"Partial'};
        throw new ApiError({message:"private-sentinel",status});
      })()});
      __setClientFactoryForTests(() => f.client as never);
      let failed = false, output = "";
      try { for await (const part of streamQuality("S","U",{simulationNarration:true})) output += part; } catch { failed = true; }
      check(`simulation narration HTTP ${status}: no retry for auth/quota/malformed, even with partial private buffer`, failed && output === "" && f.calls.stream.length === 1 && f.calls.generate.length === 0);
    }
    const partial = fakeClient({
      onStream: () => (async function* () {yield {text:'{"narration":"Discard this'};throw new ApiError({message:"private-sentinel",status:503});})(),
      onGenerate: () => ({text:'{"narration":"Only complete alternate result."}',candidates:[{finishReason:"STOP"}]}),
    });
    __setClientFactoryForTests(() => partial.client as never);
    let partialRecovered = "";
    for await (const part of streamQuality("S","U",{simulationNarration:true})) partialRecovered += part;
    check("simulation narration discards private partial bytes on 503 and emits only validated alternate output",partialRecovered==="Only complete alternate result."&&partial.calls.stream.length===1&&partial.calls.generate.length===1);
    const completed = fakeClient({onStream: () => (async function* () {
      yield {text:'{"narration":"Complete"}',candidates:[{finishReason:"STOP"}]};
      throw new ApiError({message:"private-sentinel",status:503});
    })()});
    __setClientFactoryForTests(() => completed.client as never);
    let stopped = false, stoppedOutput = "";
    try { for await (const part of streamQuality("S","U",{simulationNarration:true})) stoppedOutput += part; } catch { stopped=true; }
    check("simulation narration never restarts after STOP even on later transient failure",stopped&&stoppedOutput===""&&completed.calls.generate.length===0);
    for (const response of [
      {text:'{"narration":"Incomplete"}',candidates:[{finishReason:"MAX_TOKENS"}]},
      {text:'{"narration":""}',candidates:[{finishReason:"STOP"}]},
      new ApiError({message:"private-sentinel",status:429}),
    ]) {
      const f = fakeClient({onStream: () => {throw new ApiError({message:"private-sentinel",status:503});},onGenerate:()=>response});
      __setClientFactoryForTests(() => f.client as never);
      let failed = false, output = "";
      try { for await (const part of streamQuality("S","U",{simulationNarration:true})) output += part; } catch { failed = true; }
      check("simulation narration rejects bad buffered fallback with no third attempt", failed && output === "" && f.calls.stream.length === 1 && f.calls.generate.length === 1);
    }
    const aborted = new AbortController();
    const cancelled = fakeClient({onStream: () => {aborted.abort();throw new ApiError({message:"private-sentinel",status:503});}});
    __setClientFactoryForTests(() => cancelled.client as never);
    let cancelledFailure = false;
    try { for await (const part of streamQuality("S","U",{simulationNarration:true,signal:aborted.signal})) void part; } catch { cancelledFailure = true; }
    check("simulation narration cancellation never triggers fallback", cancelledFailure && cancelled.calls.generate.length === 0);
    check("504 is classified as gateway timeout", toCleanError(new ApiError({message: "private-sentinel", status: 504}), "callFast").message.includes("gateway timeout (HTTP 504)"));
  }

  // An incomplete or failed interpretation stream is never treated as valid
  // JSON and never invokes a second provider request.
  for (const status of [429, 504, 401]) {
    const f = fakeClient({onStream: () => (async function* () {
      yield {text: '{"status":"simulated"'};
      throw new ApiError({message: "private-sentinel", status});
    })()});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await callFast("S", "U", {simulationInterpretation: true}); } catch { rejected = true; }
    check(`simulation stream HTTP ${status}: fails closed without retry`, rejected && f.calls.stream.length === 1 && f.calls.generate.length === 0);
  }
  for (const reason of ["MAX_TOKENS", "SAFETY", undefined]) {
    const f = fakeClient({onStream: () => (async function* () {
      yield {text: '{"status":"simulated"}', ...(reason ? {candidates:[{finishReason:reason}]} : {})};
    })()});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await callFast("S", "U", {simulationInterpretation: true}); } catch { rejected = true; }
    check(`simulation stream: rejects incomplete response ${reason ?? "missing marker"}`, rejected && f.calls.generate.length === 0);
  }

  // ── callFast: error classification (no retry for auth/malformed) ────────────
  async function callFastThrowing(err: unknown): Promise<string> {
    const { client } = fakeClient({ onGenerate: () => err as Error });
    __setClientFactoryForTests(() => client as never);
    try {
      await callFast("S", "U");
      return "<no throw>";
    } catch (e) {
      return (e as Error).message;
    }
  }
  check("401 → key-rejected message",
    (await callFastThrowing(new ApiError({ message: "bad key", status: 401 }))).includes("rejected the API key"));
  check("403 → key-rejected message",
    (await callFastThrowing(new ApiError({ message: "forbidden", status: 403 }))).includes("rejected the API key"));
  check("429 → rate-limited message",
    (await callFastThrowing(new ApiError({ message: "slow down", status: 429 }))).includes("rate limited"));
  check("503 → retryable service-error message",
    (await callFastThrowing(new ApiError({ message: "unavailable", status: 503 }))).includes("retryable"));
  check("timeout/abort → timed-out message",
    (await callFastThrowing(Object.assign(new Error("deadline exceeded"), { name: "AbortError" }))).includes("timed out"));
  check("DNS/egress → could-not-reach message",
    (await callFastThrowing(Object.assign(new Error("fetch failed"), { cause: "ENOTFOUND" }))).toLowerCase().includes("could not reach"));

  check("408 → timeout message",
    (await callFastThrowing(new ApiError({ message: "private-sentinel", status: 408 }))).includes("timed out"));
  check("TimeoutError → timeout message",
    (await callFastThrowing(new DOMException("private-sentinel", "TimeoutError"))).includes("timed out"));

  // Live diagnostics must contain only safe fixed categories and timings.
  {
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    try {
      await callFastThrowing(new ApiError({ message: "private-diagnostic-sentinel", status: 429 }));
      const f = fakeClient({ onGenerate: () => ({text: "private-output-sentinel", candidates: [{finishReason: "private-reason-sentinel"}]}) });
      __setClientFactoryForTests(() => f.client as never);
      try { await callFast("private-prompt-sentinel", "private-user-sentinel"); } catch { /* expected */ }
    } finally { console.error = originalError; }
    check("live diagnostics identify quota and incomplete output",
      logged.some(line => line.includes("429") && line.includes("elapsedMs=") && line.includes("timeoutMs=")) &&
      logged.some(line => line.includes("other non-STOP reason")));
    check("live diagnostics never include raw output, request, or provider text",
      logged.length === 2 && !logged.join(" ").includes("sentinel"));
  }

  // ── redaction: the key never reaches an error message ───────────────────────
  {
    const prior = process.env.GEMINI_API_KEY;
    const sentinel = "fake-test-key-NOT-A-SECRET-1234567890";
    process.env.GEMINI_API_KEY = sentinel;
    const leaky = new ApiError({ message: `bad request near ${sentinel} here`, status: 400 });
    const cleaned = toCleanError(leaky, "callFast").message;
    check("toCleanError scrubs the API key from a 400 message",
      !cleaned.includes(sentinel) && !cleaned.includes("bad request near"));
    const leaky2 = toCleanError(new Error(`oops ${sentinel}`), "x").message;
    check("toCleanError scrubs the key from a generic Error", !leaky2.includes(sentinel));
    check("isAiConfigured true when key set", isAiConfigured() === true);
    if (prior === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prior;
  }

  // ── streamQuality: yields text, uses QUALITY model, no-retry, surfaces error ─
  {
    const { client, calls } = fakeClient({});
    __setClientFactoryForTests(() => client as never);
    let acc = "";
    for await (const t of streamQuality("SYS", "USER")) acc += t;
    check("streamQuality concatenates text chunks", acc === "hello world", JSON.stringify(acc));
    const arg = calls.stream[0];
    check("streamQuality uses the QUALITY model", arg.model === QUALITY_MODEL, arg?.model);
    check("output budget is bounded", Number(arg.config.maxOutputTokens) > 0 && Number(arg.config.maxOutputTokens) <= 8192);
    const http = arg.config.httpOptions as { retryOptions: { attempts: number } };
    check("streamQuality disables retries (no duplicate output)", http.retryOptions.attempts === 1);
  }
  {
    const { client } = fakeClient({
      onStream: () =>
        (async function* () {
          yield { text: "partial" };
          throw new ApiError({ message: "mid-stream boom", status: 500 });
        })(),
    });
    __setClientFactoryForTests(() => client as never);
    let threw = "";
    try {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of streamQuality("S", "U")) {
        /* consume */
      }
    } catch (e) {
      threw = (e as Error).message;
    }
    check("streamQuality surfaces a mid-stream failure as a clean error",
      threw.includes("streamQuality failed") && threw.includes("retryable"));
  }

  for (const reason of ["MAX_TOKENS", "SAFETY", undefined]) {
    const f = fakeClient({onGenerate: () => ({text: '{"title":"partial', candidates: reason ? [{finishReason: reason}] : []})});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await callFast("S", "U"); } catch { rejected = true; }
    check(`reject incomplete structured output: ${reason ?? "missing marker"}`, rejected);
  }
  for (const reason of ["MAX_TOKENS", undefined]) {
    const f = fakeClient({onStream: () => (async function* () {
      yield {text: "partial prose"};
      if (reason) yield {candidates: [{finishReason: reason}]};
    })()});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { for await (const chunk of streamQuality("S", "U")) void chunk; } catch { rejected = true; }
    check(`reject incomplete stream: ${reason ?? "missing marker"}`, rejected);
  }

  // Empty STOP streams must not report success; factory/config errors are
  // normalized too (construction previously happened outside the try/catch).
  for (const chunks of [[], [{text: "  ", candidates: [{finishReason: "STOP"}]}]]) {
    const f = fakeClient({onStream: () => (async function* () { yield* chunks; })()});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { for await (const t of streamQuality("S", "U")) void t; } catch { rejected = true; }
    check("empty/whitespace stream rejected even with STOP", rejected);
  }
  __setClientFactoryForTests(() => { throw new Error("private-config-sentinel"); });
  for (const operation of [async () => callFast("S", "U"), async () => { for await (const t of streamQuality("S", "U")) void t; }]) {
    let message = "";
    try { await operation(); } catch (e) { message = (e as Error).message; }
    check("factory configuration failure is normalized", message.includes("failed") && !message.includes("private-config-sentinel"));
  }
  // Buffered quality fallback is only allowed once, before meaningful output.
  async function collectQuality(signal?: AbortSignal): Promise<string> {
    let acc = "";
    for await (const chunk of streamQuality("SYS", "USER", {signal})) acc += chunk;
    return acc;
  }
  for (const status of [500, 502, 503, 504]) {
    const f = fakeClient({
      onStream: () => (async function* () {
        yield {text: "  "};
        throw new ApiError({message: "private-stream-sentinel", status});
      })(),
      onGenerate: () => ({text: "Complete fallback", candidates: [{finishReason: "STOP"}]}),
    });
    __setClientFactoryForTests(() => f.client as never);
    check(`HTTP ${status}: complete buffered text only`, await collectQuality() === "Complete fallback");
    check(`HTTP ${status}: exactly one stream + one buffered call`, f.calls.stream.length === 1 && f.calls.generate.length === 1);
    const arg = f.calls.generate[0];
    check(`HTTP ${status}: preserves quality model, prompt, budget and disables retry`,
      arg.model === QUALITY_MODEL && arg.contents === "USER" && arg.config.systemInstruction === "SYS" &&
      arg.config.maxOutputTokens === f.calls.stream[0].config.maxOutputTokens &&
      (arg.config.httpOptions as {retryOptions: {attempts: number}}).retryOptions.attempts === 1);
  }
  for (const status of [400, 401, 403, 404, 408, 429, 501]) {
    const f = fakeClient({onStream: () => { throw new ApiError({message: "private-sentinel", status}); }});
    __setClientFactoryForTests(() => f.client as never);
    let message = "";
    try { await collectQuality(); } catch (e) { message = (e as Error).message; }
    check(`HTTP ${status}: no buffered fallback or raw provider content`,
      f.calls.stream.length === 1 && f.calls.generate.length === 0 && !!message && !message.includes("private-sentinel"));
  }
  {
    const f = fakeClient({onStream: () => (async function* () {
      yield {text: "partial"};
      throw new ApiError({message: "private-sentinel", status: 503});
    })()});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await collectQuality(); } catch { rejected = true; }
    check("mid-stream 503: no duplicate generation", rejected && f.calls.generate.length === 0);
  }
  for (const result of [
    {text: "partial", candidates: [{finishReason: "MAX_TOKENS"}]},
    {text: "partial", candidates: [{finishReason: "SAFETY"}]},
    {text: "partial", candidates: []},
    {text: "  ", candidates: [{finishReason: "STOP"}]},
    new ApiError({message: "private-sentinel", status: 429}),
    new ApiError({message: "private-sentinel", status: 503}),
  ]) {
    const f = fakeClient({
      onStream: () => { throw new ApiError({message: "private-sentinel", status: 503}); },
      onGenerate: () => result,
    });
    __setClientFactoryForTests(() => f.client as never);
    let message = "";
    let yielded = false;
    try { for await (const chunk of streamQuality("SYS", "USER")) { void chunk; yielded = true; } }
    catch (e) { message = (e as Error).message; }
    check("failed/incomplete fallback emits no text and never repeats",
      !yielded && !!message && !message.includes("private-sentinel") && f.calls.generate.length === 1);
    if (result instanceof ApiError && result.status === 429)
      check("fallback quota error is distinguishable", message.includes("429"));
  }
  {
    const controller = new AbortController();
    const f = fakeClient({onStream: () => {
      controller.abort();
      throw new ApiError({message: "private-sentinel", status: 503});
    }});
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await collectQuality(controller.signal); } catch { rejected = true; }
    check("aborted stream: no fallback request", rejected && f.calls.generate.length === 0);
  }
  {
    const controller = new AbortController();
    const f = fakeClient({
      onStream: () => { throw new ApiError({message: "private-sentinel", status: 503}); },
      onGenerate: () => {
        controller.abort();
        return {text: "cancelled", candidates: [{finishReason: "STOP"}]};
      },
    });
    __setClientFactoryForTests(() => f.client as never);
    let rejected = false;
    try { await collectQuality(controller.signal); } catch { rejected = true; }
    check("fallback cancellation propagated and no text emitted", rejected && f.calls.generate.length === 1 &&
      f.calls.generate[0].config.abortSignal === controller.signal);
  }

  const savedKey = process.env.GEMINI_API_KEY;
  const savedFetch = globalThis.fetch;
  try {
    delete process.env.GEMINI_API_KEY;
    __setClientFactoryForTests(null);
    let rejected = false;
    try { await callFast("S", "U"); } catch { rejected = true; }
    check("missing key fails safely before transport", rejected && !isAiConfigured());
    process.env.GEMINI_API_KEY = "fake-key-only-never-sent";
    // Exercise the actual SDK retry policy. ALL fetches are intercepted; no
    // provider connection, real key, proxy credential or quota is involved.
    for (const status of [400, 401, 403, 429]) {
      let requests = 0;
      globalThis.fetch = (async () => {
        requests++;
        return new Response(JSON.stringify({error: {code: status, message: "private-response-sentinel"}}), {status, headers: {"content-type": "application/json"}});
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey: "fake-key-only-never-sent"}));
      let message = "";
      try { await callFast("S", "U"); } catch (e) { message = (e as Error).message; }
      check(`actual SDK ${status}: exactly one transport request`, requests === 1, String(requests));
      check(`actual SDK ${status}: no raw provider output`, !!message && !message.includes("private-response-sentinel"));
    }
    // Verify the simulation JSON profile goes through the actual buffered SSE
    // decoder and wires the response MIME type and thinking config to Gemini.
    {
      const urls: string[] = [];
      const configs: Record<string, unknown>[] = [];
      const chunks = [
        {candidates:[{content:{role:"model",parts:[{text:'{"status":"simulated",'}]}}]},
        {candidates:[{content:{role:"model",parts:[{text:'"interpretedIntent":"Evaluate completion"}'}]},finishReason:"STOP"}]},
      ];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input));
        configs.push(JSON.parse(String(init?.body)).generationConfig);
        return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {status:200, headers:{"content-type":"text/event-stream"}});
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey:"fake-key-only-never-sent"}));
      const result = JSON.parse(await callFast("S", "U", {simulationInterpretation:true}));
      check("actual SDK simulation: exactly one streaming transport request", urls.length === 1 && urls[0].includes("streamGenerateContent"));
      check("actual SDK simulation: decodes complete structured JSON", result.status === "simulated" && result.interpretedIntent === "Evaluate completion");
      check("actual SDK simulation: requests JSON MIME type", configs[0]?.responseMimeType === "application/json");
    }
    // The narration uses the same actual SDK JSON streaming path and never
    // exposes JSON envelopes or incomplete / invalid prose to the route.
    for (const raw of ['{"narration":"Before and after: 100. No change."}', '{"narration":42}', '{"narration":"  "}', '{"narration":']) {
      let requests = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests++;
        if (!String(input).includes("streamGenerateContent") || JSON.parse(String(init?.body)).generationConfig.responseMimeType !== "application/json") throw new Error("Wrong transport");
        return new Response(`data: ${JSON.stringify({candidates:[{content:{role:"model",parts:[{text:raw}]},finishReason:"STOP"}]})}\n\n`, {status:200,headers:{"content-type":"text/event-stream"}});
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey:"fake-key-only-never-sent"}));
      let output = "";
      let rejected = false;
      try { for await (const part of streamQuality("S","U",{simulationNarration:true})) output += part; } catch { rejected = true; }
      const valid = raw.includes("Before and after");
      check(`actual SDK simulation narration: ${valid ? "valid prose" : "invalid prose rejected"}`, requests === 1 && (valid ? output === "Before and after: 100. No change." && !rejected : rejected && output === ""));
    }
    // Real SDK transport (intercepted fetch): a failed streaming request falls
    // back to exactly one non-streaming completion, with no network access.
    {
      const urls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        if (urls.length === 1) return new Response(JSON.stringify({error: {code: 503, message: "private-response-sentinel"}}), {status: 503, headers: {"content-type": "application/json"}});
        return new Response(JSON.stringify({candidates: [{content: {role: "model", parts: [{text: "Buffered SDK result"}]}, finishReason: "STOP"}]}), {status: 200, headers: {"content-type": "application/json"}});
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey: "fake-key-only-never-sent"}));
      const result = await collectQuality();
      check("actual SDK: streaming to buffered transport exactly once", urls.length === 2 && urls[0].includes("streamGenerateContent") && urls[1].includes(":generateContent"));
      check("actual SDK: complete fallback output", result === "Buffered SDK result");
    }
    for (const initialStatus of [503, 429]) {
      const calls: {url:string; mime:string}[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({url:String(input),mime:JSON.parse(String(init?.body)).generationConfig.responseMimeType});
        if (calls.length === 1) return new Response(JSON.stringify({error:{code:initialStatus,message:"private-response-sentinel"}}),{status:initialStatus,headers:{"content-type":"application/json"}});
        return new Response(JSON.stringify({candidates:[{content:{role:"model",parts:[{text:'{"narration":"Verified recovered narration."}'}]},finishReason:"STOP"}]}),{status:200,headers:{"content-type":"application/json"}});
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey:"fake-key-only-never-sent"}));
      let output = "", rejected = false;
      try { for await (const part of streamQuality("S","U",{simulationNarration:true})) output += part; } catch { rejected = true; }
      check(`actual SDK simulation narration HTTP ${initialStatus}: bounded recovery or quota stop`, initialStatus === 503 ? !rejected && output === "Verified recovered narration." && calls.length === 2 && calls[0].url.includes("streamGenerateContent") && calls[1].url.includes(":generateContent") && calls.every(c=>c.mime==="application/json") : rejected && !output && calls.length === 1);
    }
    for (const streamed of [false, true]) {
      let requests = 0;
      let transportSignal: AbortSignal | null = null;
      let entered!: () => void;
      const transportEntered = new Promise<void>(resolve => { entered = resolve; });
      globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
        requests++;
        transportSignal = init?.signal ?? null;
        entered();
        return new Promise<Response>((_resolve, reject) => {
          const rejectAbort = () => reject(new DOMException("private abort detail", "AbortError"));
          if (transportSignal?.aborted) rejectAbort();
          else transportSignal?.addEventListener("abort", rejectAbort, {once: true});
        });
      }) as typeof fetch;
      __setClientFactoryForTests(() => new GoogleGenAI({apiKey: "fake-key-only-never-sent"}));
      const controller = new AbortController();
      const operation = streamed ? (async () => { for await (const chunk of streamQuality("S", "U", {signal: controller.signal})) void chunk; })()
        : callFast("S", "U", {signal: controller.signal});
      const outcome = operation.then(() => "unexpected success", error => (error as Error).message);
      await transportEntered;
      controller.abort();
      const message = await outcome;
      check(`actual SDK ${streamed ? "stream" : "fast"}: abort reaches transport`, transportSignal !== null && (transportSignal as AbortSignal).aborted);
      check(`actual SDK ${streamed ? "stream" : "fast"}: abort does not retry`, requests === 1);
      check(`actual SDK ${streamed ? "stream" : "fast"}: abort rejects safely`, message.includes("failed") && !message.includes("private abort detail"));
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    __setClientFactoryForTests(null);
  }

  console.log(`\n${"─".repeat(60)}`);
  console.log(`${pass} passed, ${fail} failed`);
  if (fail > 0) {
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("harness error:", e);
  process.exitCode = 1;
});

