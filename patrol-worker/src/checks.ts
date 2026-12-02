import type {
  ActiveSiteManifestEntry,
  Env,
  GitHubCronCheckResult,
  PipelineHealthReport,
  SiteCheckResult,
} from "./types";

export const HEALTH_REPORT_KEY = "patrol/health-report.json";
export const PATROL_STATE_KEY = "patrol/state.json";

/** Used only before the first health-report.json exists in R2. */
export const FALLBACK_ACTIVE_SITES: ActiveSiteManifestEntry[] = [
  { id: "www", feedUrl: "https://www.buzzing.cc/feed.json", tier: "index", externallyPublished: false, sources: [] },
  ...[
    "hn", "askhn", "showhn", "news", "ph", "nytimes", "wsj", "lobste", "china",
    "finance", "theguardian", "sky", "ft", "yahoo", "reuters", "bbc", "googlenews",
    "politico", "businessinsider", "reutersnew", "arstechnica",
  ].map((id) => ({
    id,
    feedUrl: `https://${id}.buzzing.cc/feed.json`,
    tier: "default" as const,
    externallyPublished: false,
    sources: [],
  })),
  ...["economist", "economistnew", "newyorker", "atlantic", "nature", "phys", "dev"].map((id) => ({
    id,
    feedUrl: `https://${id}.buzzing.cc/feed.json`,
    tier: "slow" as const,
    externallyPublished: false,
    sources: [],
  })),
];

export function numEnv(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? "").trim());
  return (raw ?? "").trim() && Number.isFinite(n) && n > 0 ? n : fallback;
}

function hoursSince(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (nowMs - t) / 3_600_000);
}

function round1(n: number | null): number | null {
  return n === null ? null : Math.round(n * 10) / 10;
}

function clip(s: string, max = 240): string {
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}

interface GhRun {
  id: number;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at?: string;
  updated_at: string;
  event: string;
}

export async function checkGitHubCron(
  env: Env,
  nowMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<GitHubCronCheckResult> {
  const result: GitHubCronCheckResult = {
    checked: false,
    apiError: null,
    latestRunAt: null,
    latestRunUrl: null,
    latestRunStatus: null,
    latestRunConclusion: null,
    consecutiveFailures: 0,
    silenceHours: null,
    stuckRunHours: null,
    stuckRunUrl: null,
    failedRunUrl: null,
    failedSteps: [],
  };
  const stuckHours = numEnv(env.CRON_STUCK_HOURS, 3.5);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "buzzing-patrol",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = (env.GITHUB_TOKEN ?? "").trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const base = `https://api.github.com/repos/${env.GITHUB_REPO}`;
  try {
    const res = await fetchFn(
      `${base}/actions/workflows/${env.GITHUB_WORKFLOW}/runs?branch=main&per_page=25`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) {
      const body = await res.text();
      result.apiError = `GitHub API HTTP ${res.status}: ${clip(body, 160)}`;
      return result;
    }
    const data = (await res.json()) as { workflow_runs?: GhRun[] };
    const runs = data.workflow_runs ?? [];
    result.checked = true;
    if (runs.length === 0) {
      result.apiError = "GitHub API returned no workflow runs";
      return result;
    }

    const newest = runs[0];
    result.latestRunAt = newest.created_at;
    result.latestRunUrl = newest.html_url;
    result.latestRunStatus = newest.status;
    result.latestRunConclusion = newest.conclusion;
    result.silenceHours = round1(hoursSince(newest.created_at, nowMs));

    for (const run of runs) {
      if (run.status === "in_progress" || run.status === "queued") {
        const h = hoursSince(run.run_started_at ?? run.created_at, nowMs);
        if (h !== null && h >= stuckHours && (result.stuckRunHours === null || h > result.stuckRunHours)) {
          result.stuckRunHours = round1(h);
          result.stuckRunUrl = run.html_url;
        }
      }
    }

    let firstFailed: GhRun | null = null;
    for (const run of runs) {
      if (run.status !== "completed") continue;
      if (run.conclusion === "cancelled" || run.conclusion === "skipped") continue;
      if (run.conclusion === "success") break;
      if (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure") {
        result.consecutiveFailures++;
        if (!firstFailed) firstFailed = run;
      }
    }

    if (firstFailed) {
      result.failedRunUrl = firstFailed.html_url;
      try {
        const jobsRes = await fetchFn(`${base}/actions/runs/${firstFailed.id}/jobs?per_page=10`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (jobsRes.ok) {
          const jobs = (await jobsRes.json()) as {
            jobs?: Array<{ name: string; steps?: Array<{ name: string; conclusion: string | null }> }>;
          };
          for (const job of jobs.jobs ?? []) {
            for (const step of job.steps ?? []) {
              if (step.conclusion === "failure") result.failedSteps.push(`${job.name} › ${step.name}`);
            }
          }
        } else {
          await jobsRes.body?.cancel();
        }
      } catch {
        // job details are best effort
      }
    }
  } catch (e) {
    result.apiError = `GitHub API request failed: ${clip(e instanceof Error ? e.message : String(e), 160)}`;
  }
  return result;
}

export async function readHealthReport(env: Env): Promise<PipelineHealthReport | null> {
  try {
    const obj = await env.FEED_BUCKET.get(HEALTH_REPORT_KEY);
    if (!obj) return null;
    const parsed = (await obj.json()) as PipelineHealthReport;
    if (!parsed || typeof parsed !== "object" || !parsed.generatedAt) return null;
    return {
      ...parsed,
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      activeSites: Array.isArray(parsed.activeSites) ? parsed.activeSites : [],
    };
  } catch (e) {
    console.error("[patrol] failed to read health report", e);
    return null;
  }
}

export function staleThresholdHours(env: Env, tier: ActiveSiteManifestEntry["tier"]): number {
  if (tier === "index") return numEnv(env.STALE_HOURS_INDEX, 6);
  if (tier === "slow") return numEnv(env.STALE_HOURS_SLOW, 96);
  return numEnv(env.STALE_HOURS_DEFAULT, 24);
}

/** Extract freshness from a JSON Feed. Items are not guaranteed chronological (e.g. www), so take the max. */
export function summarizeFeed(feed: unknown): {
  itemCount: number;
  latestBuildTime: string | null;
  maxItemPublishedAt: string | null;
} {
  const obj = (feed && typeof feed === "object" ? feed : {}) as Record<string, unknown>;
  const items = Array.isArray(obj.items) ? (obj.items as Array<Record<string, unknown>>) : [];
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const t = Date.parse(String(item?.date_published ?? ""));
    if (Number.isFinite(t) && t > maxMs) maxMs = t;
  }
  const build = typeof obj._latest_build_time === "string" ? obj._latest_build_time : null;
  return {
    itemCount: items.length,
    latestBuildTime: build,
    maxItemPublishedAt: Number.isFinite(maxMs) ? new Date(maxMs).toISOString() : null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function checkSite(
  env: Env,
  site: ActiveSiteManifestEntry,
  nowMs: number,
  fetchFn: typeof fetch = fetch,
  options?: { retryDelayMs?: number },
): Promise<SiteCheckResult> {
  const thresholdHours = staleThresholdHours(env, site.tier);
  const retryDelayMs = options?.retryDelayMs ?? 1_500;
  const base: SiteCheckResult = {
    id: site.id,
    feedUrl: site.feedUrl,
    tier: site.tier,
    externallyPublished: site.externallyPublished,
    ok: false,
    issueType: "down",
    httpStatus: null,
    itemCount: 0,
    latestBuildTime: null,
    maxItemPublishedAt: null,
    ageHours: null,
    thresholdHours,
    error: null,
  };

  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0 && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
    try {
      const url = `${site.feedUrl}${site.feedUrl.includes("?") ? "&" : "?"}patrol=${Math.floor(nowMs / 60_000)}-${attempt}`;
      const res = await fetchFn(url, {
        headers: { "User-Agent": "buzzing-patrol/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      base.httpStatus = res.status;
      if (!res.ok) {
        await res.body?.cancel();
        lastErr = `HTTP ${res.status}`;
        if (res.status < 500) break;
        continue;
      }
      // Read body text first so timeout/stream-abort errors bubble to the outer catch
      // instead of being misreported as invalid JSON.
      const bodyText = await res.text();
      let feed: unknown;
      try {
        feed = JSON.parse(bodyText);
      } catch {
        // A truncated HTTP/2 stream can also surface as a JSON SyntaxError, so allow retry.
        lastErr = "feed.json 不是合法 JSON";
        continue;
      }
      const summary = summarizeFeed(feed);
      feed = null;
      base.itemCount = summary.itemCount;
      base.latestBuildTime = summary.latestBuildTime;
      base.maxItemPublishedAt = summary.maxItemPublishedAt;
      if (summary.itemCount === 0) {
        return { ...base, issueType: "empty", error: "feed.json 中没有任何条目" };
      }
      // Prefer newest item time: a rebuild without new content refreshes _latest_build_time and would hide staleness.
      const age = hoursSince(summary.maxItemPublishedAt, nowMs) ?? hoursSince(summary.latestBuildTime, nowMs);
      base.ageHours = round1(age);
      if (age === null || age >= thresholdHours) {
        return { ...base, issueType: "stale", error: age === null ? "无法解析更新时间" : null };
      }
      return { ...base, ok: true, issueType: "ok" };
    } catch (e) {
      lastErr = clip(e instanceof Error ? e.message : String(e), 160);
    }
  }
  return { ...base, issueType: "down", error: lastErr || "请求失败" };
}

export async function checkSites(
  env: Env,
  sites: ActiveSiteManifestEntry[],
  nowMs: number,
  fetchFn: typeof fetch = fetch,
  concurrency = 4,
  options?: { retryDelayMs?: number },
): Promise<SiteCheckResult[]> {
  // Large index feed (~4 MB) is checked alone to keep isolate memory low.
  const index = sites.filter((s) => s.tier === "index");
  const rest = sites.filter((s) => s.tier !== "index");
  const results: SiteCheckResult[] = [];
  for (const s of index) results.push(await checkSite(env, s, nowMs, fetchFn, options));

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, rest.length) }, async () => {
    while (cursor < rest.length) {
      const s = rest[cursor++];
      results.push(await checkSite(env, s, nowMs, fetchFn, options));
    }
  });
  await Promise.all(workers);
  return results.sort((a, b) => a.id.localeCompare(b.id));
}
