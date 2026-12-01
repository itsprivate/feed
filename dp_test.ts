import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.175.0/testing/asserts.ts";
import Translation, {
  classifyOpenRouterHttpError,
  DEFAULT_OPENROUTER_BASE_URL,
  DEFAULT_OPENROUTER_MODELS,
  extractJsonObject,
  resolveOpenRouterConfig,
  TranslateError,
} from "./dp.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

Deno.test("resolveOpenRouterConfig falls back on empty strings and caps models at 3", () => {
  const cfg = resolveOpenRouterConfig((k) => {
    const map: Record<string, string> = {
      OPENROUTER_API_KEY: "  sk-test  ",
      OPENROUTER_BASE_URL: "   ",
      OPENROUTER_MODELS: "m1, m2 , m3, m4",
      OPENROUTER_REASONING_EFFORT: "",
    };
    return map[k];
  });
  assertEquals(cfg.apiKey, "sk-test");
  assertEquals(cfg.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
  assertEquals(cfg.models, ["m1", "m2", "m3"]);
  assertEquals(cfg.reasoningEffort, "none");

  const defaultCfg = resolveOpenRouterConfig(() => "");
  assertEquals(defaultCfg.models, DEFAULT_OPENROUTER_MODELS);
});

Deno.test("extractJsonObject handles direct JSON, markdown fences, and prose wrapper", () => {
  assertEquals(extractJsonObject('{"zh-Hans":"你好","ja":"こんにちは"}'), {
    "zh-Hans": "你好",
    ja: "こんにちは",
  });
  assertEquals(
    extractJsonObject('```json\n{"zh-Hans":"测试"}\n```'),
    { "zh-Hans": "测试" },
  );
  assertEquals(
    extractJsonObject('Here you go: {"zh-Hans":"结果"} thanks!'),
    { "zh-Hans": "结果" },
  );
});

Deno.test("classifyOpenRouterHttpError distinguishes fatal auth/billing vs permanent moderation vs retryable", () => {
  assertEquals(classifyOpenRouterHttpError(401, "application/json", '{"error":"bad key"}'), {
    permanent: false,
    fatal: true,
    retryable: false,
  });
  assertEquals(classifyOpenRouterHttpError(402, "application/json", '{"error":"no credits"}'), {
    permanent: false,
    fatal: true,
    retryable: false,
  });
  assertEquals(classifyOpenRouterHttpError(403, "application/json", '{"error":"Key limit exceeded"}'), {
    permanent: false,
    fatal: true,
    retryable: false,
  });
  assertEquals(classifyOpenRouterHttpError(403, "text/html", "<html>WAF blocked</html>"), {
    permanent: true,
    fatal: false,
    retryable: false,
  });
  assertEquals(
    classifyOpenRouterHttpError(403, "application/json", '{"error":{"message":"Flagged by moderation"}}'),
    { permanent: true, fatal: false, retryable: false },
  );
  assertEquals(classifyOpenRouterHttpError(429, "application/json", '{"error":"rate limited"}'), {
    permanent: false,
    fatal: false,
    retryable: true,
  });
  assertEquals(classifyOpenRouterHttpError(503, "application/json", "unavailable"), {
    permanent: false,
    fatal: false,
    retryable: true,
  });
});

Deno.test("Translation translates zh-Hans + ja in a single OpenRouter call and derives zh-Hant", async () => {
  let calls = 0;
  let capturedBody: Record<string, unknown> = {};
  const t = new Translation({
    apiKey: "sk-test",
    baseUrl: "https://relay.owenyoung.com/openrouter.ai/api/v1",
    models: ["openai/gpt-6-luna", "deepseek/deepseek-v4.1-flash-1017"],
    mock: false,
    retryBaseDelayMs: 0,
    fetchFn: async (_url, init) => {
      calls++;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: '```json\n{"zh-Hans":"中国科技发展","ja":"中国の技術発展","extra":"ignored"}\n```',
            },
          },
        ],
      });
    },
  });

  const res = await t.translate("China tech growth", "en", [
    "zh-Hans",
    "zh-Hant",
    "ja",
  ]);
  assertEquals(calls, 1);
  assertEquals(capturedBody.models, [
    "openai/gpt-6-luna",
    "deepseek/deepseek-v4.1-flash-1017",
  ]);
  assertEquals(res["zh-Hans"], "中国科技发展");
  assertEquals(res["ja"], "中国の技術発展");
  assertEquals(res["zh-Hant"], "中國科技發展");
  assertEquals("extra" in res, false);
});

Deno.test("Translation derives zh-Hant from zh-Hans source without network call", async () => {
  let calls = 0;
  const t = new Translation({
    apiKey: "sk-test",
    mock: false,
    fetchFn: async () => {
      calls++;
      throw new Error("should not be called");
    },
  });

  const res = await t.translate("简体中文测试", "zh-Hans", ["zh-Hant"]);
  assertEquals(calls, 0);
  assertEquals(res["zh-Hant"], "簡體中文測試");
});

Deno.test("Translation translates zh-Hant via API when only zh-Hant is missing from en source", async () => {
  let calls = 0;
  const t = new Translation({
    apiKey: "sk-test",
    mock: false,
    fetchFn: async () => {
      calls++;
      return jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"zh-Hant":"測試標題"}' },
          },
        ],
      });
    },
  });

  const res = await t.translate("Test title", "en", ["zh-Hant"]);
  assertEquals(calls, 1);
  assertEquals(res["zh-Hant"], "測試標題");
});

Deno.test("Translation fails fast (fatal=true, 1 attempt) on 401 and missing API key", async () => {
  const missingKey = new Translation({ apiKey: "", mock: false });
  const errMissing = await assertRejects(
    () => missingKey.translate("Hello", "en", ["zh-Hans"]),
    TranslateError,
  );
  assertEquals(errMissing.fatal, true);

  let calls = 0;
  const badKey = new Translation({
    apiKey: "sk-invalid",
    mock: false,
    maxRetries: 2,
    retryBaseDelayMs: 0,
    fetchFn: async () => {
      calls++;
      return jsonResponse({ error: { message: "Invalid API key" } }, 401);
    },
  });
  const err401 = await assertRejects(
    () => badKey.translate("Hello", "en", ["zh-Hans"]),
    TranslateError,
  );
  assertEquals(calls, 1);
  assertEquals(err401.fatal, true);
  assertEquals(err401.status, 401);
});

Deno.test("Translation marks content_filter refusal as permanent (non-fatal, no retry)", async () => {
  let calls = 0;
  const t = new Translation({
    apiKey: "sk-test",
    mock: false,
    maxRetries: 2,
    retryBaseDelayMs: 0,
    fetchFn: async () => {
      calls++;
      return jsonResponse({
        choices: [
          {
            finish_reason: "content_filter",
            message: { content: "", refusal: "Policy violation" },
          },
        ],
      });
    },
  });

  const err = await assertRejects(
    () => t.translate("Sensitive headline", "en", ["zh-Hans"]),
    TranslateError,
  );
  assertEquals(calls, 1);
  assertEquals(err.permanent, true);
  assertEquals(err.fatal, false);
});

Deno.test("Translation retries on 429 and downgrades HTTP 400 rejecting reasoning", async () => {
  let calls = 0;
  const payloads: Record<string, unknown>[] = [];
  const t = new Translation({
    apiKey: "sk-test",
    mock: false,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetchFn: async (_url, init) => {
      calls++;
      payloads.push(JSON.parse(String(init?.body ?? "{}")));
      if (calls === 1) {
        return jsonResponse({ error: "reasoning parameter not supported" }, 400);
      }
      if (calls === 2) {
        return jsonResponse({ error: "rate limited" }, 429, { "retry-after": "0" });
      }
      return jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"zh-Hans":"成功"}' },
          },
        ],
      });
    },
  });

  const res = await t.translate("Success", "en", ["zh-Hans"]);
  assertEquals(calls, 3);
  assert("reasoning" in payloads[0]);
  assertEquals("reasoning" in payloads[1], false);
  assertEquals(res["zh-Hans"], "成功");
});

Deno.test("Translation rejects incomplete JSON keys instead of returning partial result", async () => {
  let calls = 0;
  const t = new Translation({
    apiKey: "sk-test",
    mock: false,
    maxRetries: 1,
    retryBaseDelayMs: 0,
    fetchFn: async () => {
      calls++;
      return jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"zh-Hans":"仅中文"}' },
          },
        ],
      });
    },
  });

  const err = await assertRejects(
    () => t.translate("Only Chinese returned", "en", ["zh-Hans", "ja"]),
    TranslateError,
  );
  assertEquals(calls, 2);
  assertEquals(err.fatal, false);
  assertEquals(err.permanent, false);
  assert(err.message.includes("ja"));
});
