import type { AiDiagnosis, Env, PatrolSnapshot } from "./types";

const DEFAULT_BASE_URL = "https://relay.owenyoung.com/openrouter.ai/api/v1";
const DEFAULT_MODELS = ["openai/gpt-6-luna", "deepseek/deepseek-v4.1-flash-1017"];

const SYSTEM_PROMPT = `你是 buzzing.cc 的值班 SRE。buzzing.cc 是一个 Deno 静态站点生成器：GitHub Actions (cron.yml，每约 16 分钟由 repository_dispatch 触发) 依次执行 抓取(fetch) → 格式化(format) → 翻译(translate, 通过 OpenRouter LLM) → build_current → 上传缓存到 R2 → 构建并发布 ~30 个子站到 Cloudflare Pages。注意：externallyPublished 为 true 的站点（如 axios、bloombergnew）不在 Cloudflare Pages 上，而是通过外部流水线（tonormal/build）部署到独立自建 Caddy VPS；若仅有这些站点同时超时或异常，优先排查该 VPS 源站或 Cloudflare 回源链路。
根据给定的结构化巡检快照，判断最可能的根因，并给出具体可执行的修复步骤。只依据快照中的证据，不要编造。
只返回 JSON：{"summary":"一句话概括","likelyRootCause":"最可能根因（2-3 句）","suggestedActions":["步骤1","步骤2","步骤3"]}，使用简体中文。`;

function compactSnapshot(s: PatrolSnapshot): unknown {
  return {
    anomalyKeys: s.anomalyKeys,
    githubCron: s.githubCron,
    report: s.reportStatus,
    downSites: s.siteSummary.downSites.map((x) => ({
      id: x.id,
      externallyPublished: x.externallyPublished,
      http: x.httpStatus,
      error: x.error,
    })),
    staleSites: s.siteSummary.staleSites.map((x) => ({
      id: x.id,
      externallyPublished: x.externallyPublished,
      ageHours: x.ageHours,
      threshold: x.thresholdHours,
    })),
    brokenSources: s.brokenSources.map((x) => ({ source: x.key, sites: x.sites, streak: x.streak, error: x.error })),
  };
}

export async function diagnoseWithAi(
  env: Env,
  snapshot: PatrolSnapshot,
  fetchFn: typeof fetch = fetch,
): Promise<AiDiagnosis> {
  const apiKey = (env.OPENROUTER_API_KEY ?? "").trim();
  if (!apiKey) return { available: false, error: "未配置 OPENROUTER_API_KEY" };

  const baseUrl = (env.OPENROUTER_BASE_URL ?? "").trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
  const models = (env.OPENROUTER_TRIAGE_MODELS ?? "")
    .split(",").map((m) => m.trim()).filter(Boolean).slice(0, 3);

  try {
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://www.buzzing.cc",
        "X-Title": "Buzzing Patrol",
      },
      body: JSON.stringify({
        models: models.length > 0 ? models : DEFAULT_MODELS,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify(compactSnapshot(snapshot)).slice(0, 12_000) },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    if (!res.ok) return { available: false, error: `OpenRouter HTTP ${res.status}: ${body.slice(0, 120)}` };
    const data = JSON.parse(body) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content ?? "";
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start === -1 || end <= start) return { available: false, error: "AI 返回内容无法解析" };
    const parsed = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
    const actions = Array.isArray(parsed.suggestedActions)
      ? parsed.suggestedActions.filter((a): a is string => typeof a === "string").slice(0, 5)
      : [];
    return {
      available: true,
      model: data.model,
      summary: typeof parsed.summary === "string" ? parsed.summary.slice(0, 300) : undefined,
      likelyRootCause: typeof parsed.likelyRootCause === "string" ? parsed.likelyRootCause.slice(0, 800) : undefined,
      suggestedActions: actions.map((a) => a.slice(0, 300)),
    };
  } catch (e) {
    return { available: false, error: `AI 诊断失败：${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
  }
}
