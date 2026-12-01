import { toZhHant } from "./to-zh-hant.ts";

function isMockMode(): boolean {
  return Deno.env.get("PROD") !== "1" && Deno.env.get("MOCK") !== "0";
}

export const DEFAULT_OPENROUTER_BASE_URL =
  "https://relay.owenyoung.com/openrouter.ai/api/v1";

export const DEFAULT_OPENROUTER_MODELS = [
  "openai/gpt-6-luna",
  "deepseek/deepseek-v4.1-flash-1017",
  "deepseek/deepseek-v4-flash-0731",
];

const DEFAULT_REASONING_EFFORT = "none";
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 600;
const MAX_RETRY_AFTER_MS = 5_000;

const LANGUAGE_LABELS: Record<string, string> = {
  "zh-Hans": "Simplified Chinese (简体中文)",
  "zh-CN": "Simplified Chinese (简体中文)",
  "zh": "Simplified Chinese (简体中文)",
  "zh-Hant": "Traditional Chinese (繁體中文)",
  "zh-TW": "Traditional Chinese (繁體中文)",
  "en": "English",
  "ja": "Japanese (日本語)",
  "de": "German",
  "es": "Spanish",
  "fr": "French",
  "it": "Italian",
  "pt": "Portuguese",
  "ru": "Russian",
  "tr": "Turkish",
};

const SYSTEM_PROMPT = [
  "You are a professional news and tech headline translator.",
  "Translate the given headline accurately, naturally, and concisely into each requested target language.",
  'Keep proper nouns, product/brand names, acronyms, numbers, and media suffixes (e.g. " - Reuters") accurate and natural.',
  "Do not add commentary, quotes, or prefixes that are not in the original headline.",
  "Return ONLY a single valid JSON object whose keys are the exact requested target language codes and whose values are the translated strings.",
].join(" ");

/**
 * A translate API failure.
 *
 * - `fatal`: account-wide configuration/auth/billing error (401/402/key limit/missing key)
 *   where retrying other items cannot succeed; abort the translate stage immediately.
 * - `permanent`: payload-specific rejection (WAF 403 HTML or content_filter/moderation refusal)
 *   where retrying this exact sentence will never succeed; fall back to original text.
 * - otherwise: transient failure (429/5xx/timeout/network/malformed JSON) worth retrying later.
 */
export class TranslateError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly permanent: boolean,
    readonly fatal = false,
  ) {
    super(message);
    this.name = "TranslateError";
  }
}

export interface OpenRouterConfig {
  apiKey: string;
  baseUrl: string;
  models: string[];
  reasoningEffort: string;
}

export interface TranslationClientOptions {
  apiKey?: string;
  baseUrl?: string;
  models?: string[];
  reasoningEffort?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  mock?: boolean;
  fetchFn?: typeof fetch;
}

export function resolveOpenRouterConfig(
  getEnv: (key: string) => string | undefined = (k) => Deno.env.get(k),
): OpenRouterConfig {
  const apiKey = (getEnv("OPENROUTER_API_KEY") ?? "").trim();
  const baseUrl =
    (getEnv("OPENROUTER_BASE_URL") ?? "").trim().replace(/\/+$/, "") ||
    DEFAULT_OPENROUTER_BASE_URL;
  const rawModels = (getEnv("OPENROUTER_MODELS") ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  // OpenRouter caps the `models` fallback array at 3 entries per request.
  const models = (
    rawModels.length > 0 ? rawModels : DEFAULT_OPENROUTER_MODELS
  ).slice(0, 3);
  const reasoningEffort =
    (getEnv("OPENROUTER_REASONING_EFFORT") ?? "").trim() ||
    DEFAULT_REASONING_EFFORT;
  return { apiKey, baseUrl, models, reasoningEffort };
}

export function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced) return fenced;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  throw new Error(`Invalid JSON output: ${trimmed.slice(0, 240)}`);
}

export function classifyOpenRouterHttpError(
  status: number,
  contentType: string,
  body: string,
): { permanent: boolean; fatal: boolean; retryable: boolean } {
  const lowerBody = body.toLowerCase();
  const isModeration =
    /content_filter|moderation|safety|flagged|policy violation|prohibited/i
      .test(body);

  if (status === 401 || status === 402 || status === 404) {
    return { permanent: false, fatal: true, retryable: false };
  }

  if (status === 403) {
    if (contentType.toLowerCase().includes("text/html") || isModeration) {
      return { permanent: true, fatal: false, retryable: false };
    }
    // OpenRouter returns 403 JSON for key-limit exceeded / disabled API key.
    return { permanent: false, fatal: true, retryable: false };
  }

  if (status === 400) {
    if (isModeration) {
      return { permanent: true, fatal: false, retryable: false };
    }
    if (lowerBody.includes("invalid api key")) {
      return { permanent: false, fatal: true, retryable: false };
    }
    return { permanent: false, fatal: false, retryable: false };
  }

  if (status === 408 || status === 429 || status >= 500) {
    return { permanent: false, fatal: false, retryable: true };
  }

  return { permanent: false, fatal: false, retryable: false };
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, Math.round(seconds * 1000)));
  }
  const ts = Date.parse(headerValue);
  if (Number.isFinite(ts)) {
    const diff = ts - Date.now();
    if (diff > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, diff));
    }
  }
  return null;
}

async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createLinkedAbortController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { controller: AbortController; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);

  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export default class Translation {
  private readonly config: OpenRouterConfig;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly mockOverride?: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: TranslationClientOptions = {}) {
    const envConfig = resolveOpenRouterConfig();
    this.config = {
      apiKey: (options.apiKey ?? envConfig.apiKey).trim(),
      baseUrl:
        (options.baseUrl ?? envConfig.baseUrl).trim().replace(/\/+$/, "") ||
        DEFAULT_OPENROUTER_BASE_URL,
      models: (
        options.models && options.models.length > 0
          ? options.models
          : envConfig.models
      ).slice(0, 3),
      reasoningEffort:
        (options.reasoningEffort ?? envConfig.reasoningEffort).trim() ||
        DEFAULT_REASONING_EFFORT,
    };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryBaseDelayMs = Math.max(
      0,
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    );
    this.mockOverride = options.mock;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async translate(
    sentence: string,
    sourceLanguage: string,
    targetLanguages: string[],
    externalSignal?: AbortSignal,
  ): Promise<Record<string, string>> {
    const useMock = this.mockOverride ?? isMockMode();
    if (useMock || !sentence.trim()) {
      const response: Record<string, string> = {};
      for (const targetLanguage of targetLanguages) {
        response[targetLanguage] = sentence;
      }
      return response;
    }

    const results: Record<string, string> = {};
    const wantsZhHant = targetLanguages.includes("zh-Hant");
    const wantsZhHans = targetLanguages.includes("zh-Hans");
    const deriveZhHantFromSource =
      wantsZhHant && !wantsZhHans && sourceLanguage === "zh-Hans";

    if (deriveZhHantFromSource) {
      results["zh-Hant"] = toZhHant(sentence);
    }

    // Derive zh-Hant deterministically from zh-Hans whenever zh-Hans is requested
    // or is the source language. If only zh-Hant was requested from a non-zh-Hans
    // source (e.g. zh-Hans already cached), translate zh-Hant directly.
    const apiTargetLanguages = targetLanguages.filter((lang) => {
      if (lang === "zh-Hant") {
        return !wantsZhHans && !deriveZhHantFromSource;
      }
      return true;
    });

    if (apiTargetLanguages.length === 0) {
      return results;
    }

    if (!this.config.apiKey) {
      throw new TranslateError(
        "OPENROUTER_API_KEY environment variable is not set",
        0,
        false,
        true,
      );
    }

    const targetMap: Record<string, string> = {};
    for (const lang of apiTargetLanguages) {
      targetMap[lang] = LANGUAGE_LABELS[lang] ?? lang;
    }

    const userPrompt = JSON.stringify({
      source_language: LANGUAGE_LABELS[sourceLanguage] ?? sourceLanguage,
      target_languages: targetMap,
      text: sentence,
    });

    const url = `${this.config.baseUrl}/chat/completions`;
    let includeReasoning = this.config.reasoningEffort !== "";
    let includeResponseFormat = true;
    let lastError: Error = new TranslateError("translate failed", 0, false, false);

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (externalSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const buildPayload = () => {
        const payload: Record<string, unknown> = {
          models: this.config.models,
          temperature: 0.2,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        };
        if (includeReasoning) {
          payload.reasoning = { effort: this.config.reasoningEffort };
        }
        if (includeResponseFormat) {
          payload.response_format = { type: "json_object" };
        }
        return payload;
      };

      const { controller, cleanup, didTimeout } = createLinkedAbortController(
        this.timeoutMs,
        externalSignal,
      );

      let retryDelayMs: number | null = null;
      try {
        const res = await this.fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
            "HTTP-Referer": "https://www.buzzing.cc",
            "X-Title": "Buzzing",
          },
          body: JSON.stringify(buildPayload()),
          signal: controller.signal,
        });

        const contentType = res.headers.get("content-type") ?? "";
        const rawBody = await res.text();

        if (!res.ok) {
          const snippet = rawBody.slice(0, 300);
          // Graceful HTTP 400 downgrade if an upstream model rejects optional fields.
          if (res.status === 400) {
            let downgraded = false;
            if (includeReasoning && /reasoning/i.test(rawBody)) {
              includeReasoning = false;
              downgraded = true;
            }
            if (
              includeResponseFormat &&
              /response_format|json_object|structured/i.test(rawBody)
            ) {
              includeResponseFormat = false;
              downgraded = true;
            }
            if (downgraded && attempt < this.maxRetries) {
              continue;
            }
          }

          const { permanent, fatal, retryable } = classifyOpenRouterHttpError(
            res.status,
            contentType,
            rawBody,
          );
          const err = new TranslateError(
            `OpenRouter translate failed: HTTP ${res.status} ${contentType} ${snippet}`,
            res.status,
            permanent,
            fatal,
          );
          if (!retryable || attempt >= this.maxRetries) {
            throw err;
          }
          lastError = err;
          retryDelayMs = parseRetryAfterMs(res.headers.get("retry-after"));
        } else {
          if (!contentType.includes("application/json")) {
            const err = new TranslateError(
              `OpenRouter translate returned non-JSON: HTTP ${res.status} ${contentType} ${rawBody.slice(0, 200)}`,
              res.status,
              false,
              false,
            );
            if (attempt >= this.maxRetries) throw err;
            lastError = err;
          } else {
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(rawBody) as Record<string, unknown>;
            } catch {
              const err = new TranslateError(
                `OpenRouter translate returned malformed JSON envelope: ${rawBody.slice(0, 200)}`,
                res.status,
                false,
                false,
              );
              if (attempt >= this.maxRetries) throw err;
              lastError = err;
              data = {};
            }

            // OpenRouter can return HTTP 200 with a top-level `{ error: ... }` payload.
            if (data.error && typeof data.error === "object") {
              const errObj = data.error as Record<string, unknown>;
              const errCode = Number(errObj.code ?? res.status);
              const errBody = JSON.stringify(errObj).slice(0, 300);
              const { permanent, fatal, retryable } =
                classifyOpenRouterHttpError(
                  Number.isFinite(errCode) ? errCode : 500,
                  "application/json",
                  errBody,
                );
              const err = new TranslateError(
                `OpenRouter API error: ${errBody}`,
                Number.isFinite(errCode) ? errCode : 500,
                permanent,
                fatal,
              );
              if (!retryable || attempt >= this.maxRetries) {
                throw err;
              }
              lastError = err;
            } else if (Array.isArray(data.choices) && data.choices.length > 0) {
              const choice = data.choices[0] as Record<string, unknown>;
              const finishReason = String(choice.finish_reason ?? "");
              const message = (choice.message ?? {}) as Record<string, unknown>;
              const refusal = typeof message.refusal === "string"
                ? message.refusal.trim()
                : "";

              if (
                finishReason === "content_filter" ||
                refusal.length > 0
              ) {
                throw new TranslateError(
                  `OpenRouter refused headline (${finishReason || "refusal"}): ${refusal.slice(0, 200)}`,
                  res.status,
                  true,
                  false,
                );
              }

              const content = typeof message.content === "string"
                ? message.content
                : "";
              if (!content.trim()) {
                const err = new TranslateError(
                  `OpenRouter returned empty content (finish_reason=${finishReason})`,
                  res.status,
                  false,
                  false,
                );
                if (attempt >= this.maxRetries) throw err;
                lastError = err;
              } else {
                let parsed: Record<string, unknown>;
                try {
                  parsed = extractJsonObject(content);
                } catch (parseErr) {
                  const err = new TranslateError(
                    `OpenRouter returned invalid translation JSON: ${
                      parseErr instanceof Error
                        ? parseErr.message
                        : String(parseErr)
                    }`,
                    res.status,
                    false,
                    false,
                  );
                  if (attempt >= this.maxRetries) throw err;
                  lastError = err;
                  parsed = {};
                }

                if (Object.keys(parsed).length > 0) {
                  const missing: string[] = [];
                  const translatedForBatch: Record<string, string> = {};
                  for (const lang of apiTargetLanguages) {
                    const val = parsed[lang];
                    if (typeof val === "string" && val.trim().length > 0) {
                      translatedForBatch[lang] = val.trim();
                    } else {
                      missing.push(lang);
                    }
                  }
                  if (missing.length === 0) {
                    Object.assign(results, translatedForBatch);
                    if (wantsZhHant && !results["zh-Hant"] && results["zh-Hans"]) {
                      results["zh-Hant"] = toZhHant(results["zh-Hans"]);
                    }
                    return results;
                  }
                  const err = new TranslateError(
                    `OpenRouter translation missing required keys [${missing.join(", ")}]`,
                    res.status,
                    false,
                    false,
                  );
                  if (attempt >= this.maxRetries) throw err;
                  lastError = err;
                }
              }
            } else {
              const err = new TranslateError(
                `OpenRouter returned no choices: ${rawBody.slice(0, 200)}`,
                res.status,
                false,
                false,
              );
              if (attempt >= this.maxRetries) throw err;
              lastError = err;
            }
          }
        }
      } catch (err) {
        if (err instanceof TranslateError) {
          throw err;
        }
        if (externalSignal?.aborted) {
          throw err;
        }
        const msg = didTimeout()
          ? `OpenRouter request timed out after ${this.timeoutMs}ms`
          : err instanceof Error
          ? err.message
          : String(err);
        const wrapped = new TranslateError(msg, 0, false, false);
        if (attempt >= this.maxRetries) {
          throw wrapped;
        }
        lastError = wrapped;
      } finally {
        cleanup();
      }

      const backoffMs = retryDelayMs ??
        Math.round(
          this.retryBaseDelayMs * Math.pow(2, attempt) * (0.8 + Math.random() * 0.4),
        );
      await sleepWithSignal(backoffMs, externalSignal);
    }

    throw lastError;
  }
}
