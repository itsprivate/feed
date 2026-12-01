import type {
  ConfirmedBrokenSource,
  PatrolDecision,
  PatrolSnapshot,
  PatrolState,
  PipelineHealthReport,
} from "./types";

// Cron ticks every 30 minutes, so a 90-minute burst cooldown suppresses 3 ticks
// while still allowing prompt escalation for genuinely new incidents.
export const BURST_COOLDOWN_MS = 90 * 60_000;
export const REMINDER_INTERVAL_MS = 24 * 60 * 60_000;
export const MAX_STATE_KEYS = 200;

export function createEmptyPatrolState(): PatrolState {
  return {
    lastAlertedAt: null,
    lastAlertedKeys: [],
    lastSeenReportAt: null,
    sourceStreaks: {},
  };
}

export function parsePatrolState(raw: unknown): PatrolState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyPatrolState();
  }
  const obj = raw as Record<string, unknown>;
  const lastAlertedAt =
    typeof obj.lastAlertedAt === "string" && obj.lastAlertedAt.trim()
      ? obj.lastAlertedAt.trim()
      : null;
  const lastAlertedKeys = Array.isArray(obj.lastAlertedKeys)
    ? obj.lastAlertedKeys
        .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        .slice(0, MAX_STATE_KEYS)
    : [];
  const lastSeenReportAt =
    typeof obj.lastSeenReportAt === "string" && obj.lastSeenReportAt.trim()
      ? obj.lastSeenReportAt.trim()
      : null;
  const sourceStreaks: Record<string, number> = {};
  if (obj.sourceStreaks && typeof obj.sourceStreaks === "object" && !Array.isArray(obj.sourceStreaks)) {
    for (const [k, v] of Object.entries(obj.sourceStreaks as Record<string, unknown>)) {
      const n = Number(v);
      if (k.trim() && Number.isFinite(n) && n > 0) {
        sourceStreaks[k] = Math.trunc(n);
      }
    }
  }
  return {
    lastAlertedAt,
    lastAlertedKeys,
    lastSeenReportAt,
    sourceStreaks,
  };
}

/**
 * Updates per-source failure streaks ONLY when a genuinely new health-report.json
 * has arrived (identified by `report.generatedAt !== prevState.lastSeenReportAt`),
 * preventing two 30m patrol ticks during a long CI run from double-counting the same blip.
 */
export function updateSourceStreaks(
  prevState: PatrolState,
  report: PipelineHealthReport | null,
): {
  changed: boolean;
  lastSeenReportAt: string | null;
  sourceStreaks: Record<string, number>;
} {
  if (!report || !report.generatedAt) {
    return {
      changed: false,
      lastSeenReportAt: prevState.lastSeenReportAt,
      sourceStreaks: { ...prevState.sourceStreaks },
    };
  }

  if (report.generatedAt === prevState.lastSeenReportAt) {
    return {
      changed: false,
      lastSeenReportAt: prevState.lastSeenReportAt,
      sourceStreaks: { ...prevState.sourceStreaks },
    };
  }

  const nextStreaks: Record<string, number> = {};
  for (const src of report.sources) {
    if (src.status === "skipped") continue;
    const isBroken = src.status === "error" || (src.status === "ok" && src.rawCount === 0);
    if (isBroken) {
      nextStreaks[src.key] = (prevState.sourceStreaks[src.key] ?? 0) + 1;
    }
  }

  return {
    changed: true,
    lastSeenReportAt: report.generatedAt,
    sourceStreaks: nextStreaks,
  };
}

/**
 * Selects sources powering at least one active visible site whose failure/0-item streak
 * reached `confirmRuns` distinct health reports.
 */
export function selectConfirmedBrokenSources(
  report: PipelineHealthReport | null,
  sourceStreaks: Record<string, number>,
  confirmRuns: number,
): ConfirmedBrokenSource[] {
  if (!report) return [];
  const activeSiteIds = new Set(report.activeSites.map((s) => s.id));
  const broken: ConfirmedBrokenSource[] = [];

  for (const src of report.sources) {
    if (src.status === "skipped") continue;
    const streak = sourceStreaks[src.key] ?? 0;
    if (streak < confirmRuns) continue;

    // Only alert for sources powering active visible sites (ignore hidden/retired sites).
    const activeSitesUsingSource = src.sites.filter((id) => activeSiteIds.has(id));
    if (activeSitesUsingSource.length === 0) continue;

    broken.push({
      key: src.key,
      sourceId: src.sourceId,
      sourceName: src.sourceName,
      url: src.url,
      sites: activeSitesUsingSource,
      streak,
      rawCount: src.rawCount,
      error: src.error ?? (src.rawCount === 0 ? "抓取返回 0 条原始数据" : null),
    });
  }

  return broken.sort((a, b) => b.streak - a.streak || a.key.localeCompare(b.key));
}

export function buildAnomalyKeys(params: {
  githubCron: PatrolSnapshot["githubCron"];
  reportStatus: PatrolSnapshot["reportStatus"];
  siteSummary: PatrolSnapshot["siteSummary"];
  brokenSources: ConfirmedBrokenSource[];
  cronFailureThreshold: number;
  cronSilenceHours: number;
  cronStuckHours: number;
}): string[] {
  const keys = new Set<string>();
  const {
    githubCron,
    reportStatus,
    siteSummary,
    brokenSources,
    cronFailureThreshold,
    cronSilenceHours,
    cronStuckHours,
  } = params;

  if (githubCron.apiError) {
    keys.add("cron:api_error");
  }
  if (githubCron.consecutiveFailures >= cronFailureThreshold) {
    keys.add("cron:consecutive_failures");
  }
  if (
    githubCron.silenceHours !== null &&
    githubCron.silenceHours >= cronSilenceHours
  ) {
    keys.add("cron:silent");
  }
  if (
    githubCron.stuckRunHours !== null &&
    githubCron.stuckRunHours >= cronStuckHours
  ) {
    keys.add("cron:stuck_run");
  }

  if (reportStatus.present && reportStatus.status === "failed") {
    keys.add("pipeline:source_failed");
  }
  if (reportStatus.present && reportStatus.stale) {
    keys.add("pipeline:report_stale");
  }

  // When an upstream pipeline outage is already active, collapse downstream per-site
  // staleness into a single aggregate key so sites crossing their 24h threshold one-by-one
  // do not trigger a fresh alert email every 90 minutes. Still list every stale site in email.
  const hasUpstreamOutage =
    keys.has("cron:consecutive_failures") ||
    keys.has("cron:silent") ||
    keys.has("pipeline:source_failed");

  for (const site of siteSummary.downSites) {
    keys.add(`site:down:${site.id}`);
  }

  if (siteSummary.staleSites.length > 0) {
    if (hasUpstreamOutage) {
      keys.add("site:stale_during_outage");
    } else {
      for (const site of siteSummary.staleSites) {
        keys.add(`site:stale:${site.id}`);
      }
    }
  }

  for (const src of brokenSources) {
    keys.add(`source:broken:${src.key}`);
  }

  return Array.from(keys).sort().slice(0, MAX_STATE_KEYS);
}

export function decidePatrolAlert(
  anomalyKeys: readonly string[],
  prevState: PatrolState,
  nowMs: number,
  options?: { burstCooldownMs?: number; reminderIntervalMs?: number },
): PatrolDecision {
  const burstCooldownMs = options?.burstCooldownMs ?? BURST_COOLDOWN_MS;
  const reminderIntervalMs = options?.reminderIntervalMs ?? REMINDER_INTERVAL_MS;

  if (anomalyKeys.length === 0) {
    return {
      shouldSend: false,
      isReminder: false,
      shouldClearAlertState:
        prevState.lastAlertedKeys.length > 0 || prevState.lastAlertedAt !== null,
      newKeys: [],
      reason: "healthy",
    };
  }

  const prevKeySet = new Set(prevState.lastAlertedKeys);
  const newKeys = anomalyKeys.filter((k) => !prevKeySet.has(k));
  const lastAlertMs = prevState.lastAlertedAt
    ? Date.parse(prevState.lastAlertedAt)
    : Number.NaN;
  const elapsedMs = Number.isFinite(lastAlertMs)
    ? nowMs - lastAlertMs
    : Number.POSITIVE_INFINITY;

  if (newKeys.length > 0) {
    if (elapsedMs >= 0 && elapsedMs < burstCooldownMs) {
      return {
        shouldSend: false,
        isReminder: false,
        shouldClearAlertState: false,
        newKeys,
        reason: "burst_cooldown",
      };
    }
    return {
      shouldSend: true,
      isReminder: false,
      shouldClearAlertState: false,
      newKeys,
      reason: "new_anomalies",
    };
  }

  if (elapsedMs >= reminderIntervalMs) {
    return {
      shouldSend: true,
      isReminder: true,
      shouldClearAlertState: false,
      newKeys: [],
      reason: "daily_reminder",
    };
  }

  return {
    shouldSend: false,
    isReminder: false,
    shouldClearAlertState: false,
    newKeys: [],
    reason: "already_alerted",
  };
}
