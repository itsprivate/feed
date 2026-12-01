import { Config, SiteConfig } from "./interface.ts";
import { isDev, siteIdentifierToDomain } from "./util.ts";

export type SourceHealthStatus = "ok" | "error" | "skipped";

export interface SourceHealthEntry {
  key: string;
  sourceId: string;
  sourceName: string;
  url: string;
  sites: string[];
  status: SourceHealthStatus;
  rawCount: number;
  savedCount: number;
  error?: string;
}

export interface TranslateHealthSummary {
  totalFiles: number;
  apiTranslated: number;
  cacheHit: number;
  failed: number;
  permanentFallback: number;
  remainingFormated: number;
  abortError?: string;
}

export interface ActiveSiteManifestEntry {
  id: string;
  feedUrl: string;
  tier: "index" | "default" | "slow";
  externallyPublished: boolean;
  sources: string[];
}

export interface PipelineHealthReport {
  schemaVersion: 1;
  generatedAt: string;
  runId: string | null;
  commitSha: string | null;
  status: "ok" | "failed";
  failedStage: string | null;
  errorMessage: string | null;
  sources: SourceHealthEntry[];
  translate: TranslateHealthSummary | null;
  activeSites: ActiveSiteManifestEntry[];
}

export interface RunHealthCollector {
  sources: Map<string, SourceHealthEntry>;
  translate: TranslateHealthSummary | null;
}

const SLOW_CADENCE_SITES = new Set([
  "economist",
  "economistnew",
  "newyorker",
  "atlantic",
  "nature",
  "bigthink",
  "phys",
  "dev",
]);

export function createRunHealthCollector(): RunHealthCollector {
  return {
    sources: new Map<string, SourceHealthEntry>(),
    translate: null,
  };
}

/**
 * Strip query parameters from URLs so no embedded tokens or cookies leak into R2 reports.
 */
export function sanitizeUrlForReport(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return trimmed.split("?")[0].slice(0, 200);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeErrorForReport(err: unknown): string {
  const raw = err instanceof Error
    ? err.cause instanceof Error
      ? `${err.message}: ${err.cause.message}`
      : err.message
    : String(err);
  let sanitized = raw
    .replace(/https?:\/\/[^\s"'<>]+/g, (m) => sanitizeUrlForReport(m))
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***");
  const proxyBase = (Deno.env.get("FETCH_PROXY_URL") ?? "").trim();
  if (proxyBase) {
    try {
      const parsed = new URL(proxyBase);
      const trimmedPath = parsed.pathname.replace(/\/+$/, "");
      const tokens = Array.from(
        new Set(
          [
            trimmedPath ? `${parsed.origin}${trimmedPath}` : "",
            parsed.host,
            parsed.hostname,
          ].filter(Boolean),
        ),
      ).sort((a, b) => b.length - a.length);
      for (const token of tokens) {
        sanitized = sanitized.replace(
          new RegExp(escapeRegExp(token), "gi"),
          "[redacted-proxy]",
        );
      }
    } catch {
      // ignore invalid proxy URL
    }
  }
  return sanitized
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function buildActiveSitesManifest(
  config: Config,
): ActiveSiteManifestEntry[] {
  const entries: ActiveSiteManifestEntry[] = [];

  if (config.sites.www) {
    entries.push({
      id: "www",
      feedUrl: `https://${siteIdentifierToDomain("www", config.sites.www)}/feed.json`,
      tier: "index",
      externallyPublished: false,
      sources: [],
    });
  }

  for (const [siteId, siteConfig] of Object.entries(config.sites)) {
    if (
      siteId === "www" ||
      siteId === "devfeed" ||
      siteConfig.standalone ||
      siteConfig.stop ||
      siteConfig.hide ||
      siteConfig.dev
    ) {
      continue;
    }
    const sources = (siteConfig.tags ?? []).filter((tag) =>
      tag.startsWith("source-")
    );
    if (sources.length === 0) {
      continue;
    }
    const domain = siteIdentifierToDomain(siteId, siteConfig as SiteConfig);
    entries.push({
      id: siteId,
      feedUrl: `https://${domain}/feed.json`,
      tier: SLOW_CADENCE_SITES.has(siteId) ? "slow" : "default",
      externallyPublished: Boolean(siteConfig.no_publish),
      sources,
    });
  }

  return entries;
}

export function getHealthReportFilePath(): string {
  return isDev() ? "./health-report.json" : "./prod-health-report.json";
}

export function finalizeHealthReport(params: {
  collector: RunHealthCollector;
  config: Config;
  failedStage: string | null;
  error: unknown;
}): PipelineHealthReport {
  const { collector, config, failedStage, error } = params;
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runId: (Deno.env.get("GITHUB_RUN_ID") ?? "").trim() || null,
    commitSha: (Deno.env.get("GITHUB_SHA") ?? "").trim() || null,
    status: failedStage ? "failed" : "ok",
    failedStage,
    errorMessage: error ? sanitizeErrorForReport(error) : null,
    sources: Array.from(collector.sources.values()),
    translate: collector.translate,
    activeSites: buildActiveSitesManifest(config),
  };
}
