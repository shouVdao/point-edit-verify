/**
 * OpenAI-compatible / DeepSeek Chat Completions HTTP client with honest token
 * usage accounting and bounded transparent retries.
 *
 * Security & honesty invariants:
 * - Reads API key ONLY from `process.env[apiKeyEnv]` in-process.
 * - Never includes the API key in returned objects, errors, or logs.
 * - Preserves `reasoning_content` on assistant messages for multi-turn thinking
 *   tool-calling models (e.g. `deepseek-flash`).
 * - Never fabricates `0` for unknown cache splits: sets `usage_complete: true`
 *   ONLY iff every API turn reported finite numbers for all 4 billing buckets.
 */
import { redactSecrets } from "./redactor.mjs";

export const DEFAULT_LLM_ENDPOINT = "https://api.deepseek.com/chat/completions";
export const DEFAULT_API_KEY_ENV = "DEEPSEEK_API_KEY";
export const FALLBACK_API_KEY_ENV = "PEV_BENCH_API_KEY";
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000; // 5 minutes per request
export const DEFAULT_RETRY_BASE_DELAY_MS = 8_000; // 8s -> 24s exponential backoff (<=2 retries per spec §3.2)

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 529]);

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Resolves the API key environment variable name and in-process secret value.
 * Never returns the value in metadata meant for disk; callers must keep `apiKey`
 * strictly in memory and pass it to `extraSecrets` for redaction.
 *
 * @param {string | undefined | null} requestedEnvName
 * @returns {{ envName: string, apiKey: string }}
 */
export function resolveApiKeyFromEnv(requestedEnvName) {
  if (requestedEnvName && requestedEnvName.trim().length > 0) {
    const name = requestedEnvName.trim();
    const val = process.env[name];
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new Error(
        `Required API key environment variable "${name}" is not set or empty.`
      );
    }
    return { envName: name, apiKey: val.trim() };
  }

  for (const name of [DEFAULT_API_KEY_ENV, FALLBACK_API_KEY_ENV]) {
    const val = process.env[name];
    if (typeof val === "string" && val.trim().length > 0) {
      return { envName: name, apiKey: val.trim() };
    }
  }

  throw new Error(
    `No API key found in environment. Set ${DEFAULT_API_KEY_ENV} (or ${FALLBACK_API_KEY_ENV}, or pass --api-key-env <VAR_NAME>).`
  );
}

/**
 * Normalizes one Chat Completions `usage` object into the 4 billing buckets +
 * reasoning subset strictly obeying spec §4.1 & DeepSeek prefix cache rules.
 *
 * @param {any} rawUsage
 */
export function normalizeTurnUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return {
      input_uncached_tokens: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      cache_write_accounting: "unavailable",
      output_tokens: null,
      reasoning_tokens: null,
      raw_prompt_tokens: null,
      raw_total_tokens: null,
      turn_usage_complete: false,
    };
  }

  const promptTokens = finiteOrNull(rawUsage.prompt_tokens);
  const completionTokens = finiteOrNull(rawUsage.completion_tokens);
  const totalTokens = finiteOrNull(rawUsage.total_tokens);
  const hitTokens = finiteOrNull(rawUsage.prompt_cache_hit_tokens);
  const missTokens = finiteOrNull(rawUsage.prompt_cache_miss_tokens);
  const detailsCached = finiteOrNull(rawUsage.prompt_tokens_details?.cached_tokens);
  const reasoningTokens = finiteOrNull(rawUsage.completion_tokens_details?.reasoning_tokens);
  const explicitCacheWrite =
    finiteOrNull(rawUsage.cache_write_input_tokens) ??
    finiteOrNull(rawUsage.cache_creation_input_tokens) ??
    finiteOrNull(rawUsage.prompt_tokens_details?.cache_creation_tokens) ??
    finiteOrNull(rawUsage.prompt_tokens_details?.cache_write_tokens);

  const cacheRead = hitTokens ?? detailsCached;

  let inputUncached = null;
  if (missTokens !== null) {
    inputUncached = missTokens;
  } else if (promptTokens !== null && detailsCached !== null && promptTokens >= detailsCached) {
    inputUncached = promptTokens - detailsCached;
  }

  let cacheWrite = null;
  let cacheWriteAccounting = "unavailable";
  if (explicitCacheWrite !== null) {
    cacheWrite = explicitCacheWrite;
    cacheWriteAccounting = "explicit_provider_field";
  } else if (
    hitTokens !== null &&
    missTokens !== null &&
    promptTokens !== null &&
    hitTokens + missTokens === promptTokens
  ) {
    // DeepSeek prefix cache explicitly partitions prompt_tokens into hit + miss
    // with cache-write cost included in prompt_cache_miss_tokens.
    cacheWrite = 0;
    cacheWriteAccounting = "included_in_input_uncached_deepseek_prefix_cache";
  }

  const outputTokens = completionTokens;
  const complete =
    inputUncached !== null &&
    cacheRead !== null &&
    cacheWrite !== null &&
    outputTokens !== null;

  return {
    input_uncached_tokens: inputUncached,
    cache_read_input_tokens: cacheRead,
    cache_write_input_tokens: cacheWrite,
    cache_write_accounting: cacheWriteAccounting,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    raw_prompt_tokens: promptTokens,
    raw_total_tokens: totalTokens,
    turn_usage_complete: complete,
  };
}

/**
 * Aggregates normalized per-turn usage records honestly into the run's `usage.json`
 * numeric totals. Any missing bucket on any turn yields `null` and `usage_complete: false`.
 *
 * @param {Array<ReturnType<typeof normalizeTurnUsage>>} turnUsages
 */
export function aggregateTurnUsages(turnUsages) {
  if (!Array.isArray(turnUsages) || turnUsages.length === 0) {
    return {
      turns: 0,
      input_uncached_tokens: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      cache_write_accounting: "unavailable",
      output_tokens: null,
      reasoning_tokens: null,
      total_billed_tokens: null,
      fixed_overhead_tokens: null,
      usage_complete: false,
      raw_prompt_tokens_sum: null,
      raw_total_tokens_sum: null,
    };
  }

  const sumStrict = (key) => {
    if (turnUsages.some((t) => typeof t[key] !== "number" || !Number.isFinite(t[key]))) {
      return null;
    }
    return turnUsages.reduce((acc, t) => acc + t[key], 0);
  };

  const inputUncached = sumStrict("input_uncached_tokens");
  const cacheRead = sumStrict("cache_read_input_tokens");
  const cacheWrite = sumStrict("cache_write_input_tokens");
  const outputTokens = sumStrict("output_tokens");
  const rawPromptSum = sumStrict("raw_prompt_tokens");
  const rawTotalSum = sumStrict("raw_total_tokens");

  const reasoningNums = turnUsages
    .map((t) => t.reasoning_tokens)
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  const reasoningTokens =
    reasoningNums.length > 0 ? reasoningNums.reduce((a, b) => a + b, 0) : null;

  const allFourKnown =
    inputUncached !== null &&
    cacheRead !== null &&
    cacheWrite !== null &&
    outputTokens !== null;

  const totalBilled = allFourKnown
    ? inputUncached + cacheRead + cacheWrite + outputTokens
    : null;

  const usageComplete =
    allFourKnown && turnUsages.every((t) => t.turn_usage_complete === true);

  const accountings = [...new Set(turnUsages.map((t) => t.cache_write_accounting))];
  const cacheWriteAccounting =
    accountings.length === 1 ? accountings[0] : accountings.length > 1 ? "mixed" : "unavailable";

  return {
    turns: turnUsages.length,
    input_uncached_tokens: inputUncached,
    cache_read_input_tokens: cacheRead,
    cache_write_input_tokens: cacheWrite,
    cache_write_accounting: cacheWriteAccounting,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    total_billed_tokens: totalBilled,
    fixed_overhead_tokens: null,
    usage_complete: usageComplete,
    raw_prompt_tokens_sum: rawPromptSum,
    raw_total_tokens_sum: rawTotalSum,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class LlmApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number | null, retryable?: boolean, retriesAttempted?: number }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "LlmApiError";
    this.status = meta.status ?? null;
    this.retryable = Boolean(meta.retryable);
    this.retriesAttempted = meta.retriesAttempted ?? 0;
  }
}

/**
 * Calls an OpenAI-compatible Chat Completions endpoint with transparent bounded
 * retries (<= 2) on HTTP 429/5xx or transient network errors.
 *
 * @param {{
 *   endpoint?: string,
 *   apiKey: string,
 *   model: string,
 *   messages: Array<Record<string, any>>,
 *   tools?: Array<Record<string, any>>,
 *   temperature?: number,
 *   maxTokens?: number,
 *   maxRetries?: number,
 *   requestTimeoutMs?: number,
 *   remainingBudgetMs?: number,
 *   extraSecrets?: string[],
 * }} options
 */
export async function callChatCompletion(options) {
  const endpoint = options.endpoint ?? DEFAULT_LLM_ENDPOINT;
  const maxRetries = Math.min(2, Math.max(0, options.maxRetries ?? 2));
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const extraSecrets = [options.apiKey, ...(options.extraSecrets ?? [])];
  const startWall = Date.now();

  const computeBackoffMs = (attempt, leftMs, retryAfterHeader = null) => {
    const expMs = retryBaseDelayMs * 3 ** attempt;
    let targetMs = expMs;
    if (retryAfterHeader) {
      const sec = Number(retryAfterHeader);
      if (Number.isFinite(sec) && sec > 0) {
        targetMs = Math.max(targetMs, Math.min(45_000, Math.round(sec * 1000)));
      }
    }
    return Math.min(targetMs, Math.max(200, leftMs - 1000));
  };

  const bodyObj = {
    model: options.model,
    messages: options.messages,
    temperature: options.temperature ?? 0,
    ...(typeof options.maxTokens === "number" && options.maxTokens > 0
      ? { max_tokens: options.maxTokens }
      : {}),
    ...(Array.isArray(options.tools) && options.tools.length > 0
      ? { tools: options.tools, tool_choice: "auto" }
      : {}),
  };
  const bodyJson = JSON.stringify(bodyObj);

  let retriesAttempted = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const elapsed = Date.now() - startWall;
    const budgetLeft =
      typeof options.remainingBudgetMs === "number"
        ? options.remainingBudgetMs - elapsed
        : requestTimeoutMs;

    if (budgetLeft <= 250) {
      throw new LlmApiError("Wall-clock budget exhausted before LLM request.", {
        status: null,
        retryable: false,
        retriesAttempted,
      });
    }

    const effectiveTimeout = Math.max(1000, Math.min(requestTimeoutMs, budgetLeft));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: bodyJson,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const rawText = await response.text();
      if (!response.ok) {
        const retryable = RETRYABLE_HTTP_STATUSES.has(response.status);
        const safeSnippet = redactSecrets(rawText.slice(0, 600), extraSecrets);
        if (retryable && attempt < maxRetries) {
          retriesAttempted += 1;
          const backoffMs = computeBackoffMs(attempt, budgetLeft, response.headers.get("retry-after"));
          await sleep(backoffMs);
          continue;
        }
        throw new LlmApiError(
          `LLM API HTTP ${response.status}: ${safeSnippet}`,
          { status: response.status, retryable, retriesAttempted }
        );
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch (parseErr) {
        const safeErr = redactSecrets(
          parseErr instanceof Error ? parseErr.message : String(parseErr),
          extraSecrets
        );
        throw new LlmApiError(`LLM API returned invalid JSON: ${safeErr}`, {
          status: response.status,
          retryable: false,
          retriesAttempted,
        });
      }

      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      const rawMessage = choice?.message;
      if (!rawMessage || typeof rawMessage !== "object") {
        throw new LlmApiError("LLM API response missing choices[0].message.", {
          status: response.status,
          retryable: false,
          retriesAttempted,
        });
      }

      // Preserve `reasoning_content` verbatim when returned (DeepSeek thinking multi-turn tool-calling).
      /** @type {Record<string, any>} */
      const message = {
        role: "assistant",
        content: typeof rawMessage.content === "string" ? rawMessage.content : rawMessage.content ?? "",
      };
      if (typeof rawMessage.reasoning_content === "string") {
        message.reasoning_content = rawMessage.reasoning_content;
      }
      if (Array.isArray(rawMessage.tool_calls) && rawMessage.tool_calls.length > 0) {
        message.tool_calls = rawMessage.tool_calls;
      }

      const turnUsage = normalizeTurnUsage(data.usage);

      return {
        model: typeof data.model === "string" ? data.model : options.model,
        finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
        message,
        usage: turnUsage,
        retriesAttempted,
        elapsedMs: Math.max(0, Date.now() - startWall),
      };
    } catch (error) {
      clearTimeout(timer);
      if (error instanceof LlmApiError) {
        throw error;
      }
      const isAbort = error?.name === "AbortError";
      const safeMsg = redactSecrets(
        error instanceof Error ? error.message : String(error),
        extraSecrets
      );
      if (attempt < maxRetries) {
        const elapsedNow = Date.now() - startWall;
        const leftNow =
          typeof options.remainingBudgetMs === "number"
            ? options.remainingBudgetMs - elapsedNow
            : requestTimeoutMs;
        if (leftNow > 1500) {
          retriesAttempted += 1;
          const backoffMs = computeBackoffMs(attempt, leftNow);
          await sleep(backoffMs);
          continue;
        }
      }
      throw new LlmApiError(
        isAbort
          ? `LLM API request timed out after ${effectiveTimeout}ms`
          : `LLM API network error: ${safeMsg}`,
        { status: null, retryable: true, retriesAttempted }
      );
    }
  }

  throw new LlmApiError("LLM API exhausted all retry attempts.", {
    status: null,
    retryable: true,
    retriesAttempted,
  });
}
