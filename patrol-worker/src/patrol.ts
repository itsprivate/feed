import { diagnoseWithAi } from "./ai";
import {
  checkGitHubCron,
  checkSites,
  FALLBACK_ACTIVE_SITES,
  numEnv,
  PATROL_STATE_KEY,
  readHealthReport,
} from "./checks";
import {
  buildAnomalyKeys,
  decidePatrolAlert,
  MAX_STATE_KEYS,
  parsePatrolState,
  selectConfirmedBrokenSources,
  updateSiteDownStreaks,
  updateSourceStreaks,
} from "./decision";
import { buildAlertEmail, sendAlertEmail } from "./mailer";
import type { Env, PatrolRunResult, PatrolSnapshot, PatrolState } from "./types";

export interface PatrolDeps {
  fetchFn?: typeof fetch;
  now?: Date;
  retryDelayMs?: number;
}

async function readState(env: Env): Promise<PatrolState> {
  try {
    const obj = await env.FEED_BUCKET.get(PATROL_STATE_KEY);
    return parsePatrolState(obj ? await obj.json() : null);
  } catch {
    return parsePatrolState(null);
  }
}

async function writeState(env: Env, state: PatrolState): Promise<void> {
  await env.FEED_BUCKET.put(PATROL_STATE_KEY, JSON.stringify(state, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function runPatrol(
  env: Env,
  options: { dryRun?: boolean; force?: boolean } = {},
  deps: PatrolDeps = {},
): Promise<PatrolRunResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();

  const [prevState, report, githubCron] = await Promise.all([
    readState(env),
    readHealthReport(env),
    checkGitHubCron(env, nowMs, fetchFn),
  ]);

  const activeSites = report && report.activeSites.length > 0 ? report.activeSites : FALLBACK_ACTIVE_SITES;
  const siteResults = await checkSites(env, activeSites, nowMs, fetchFn, 4, {
    retryDelayMs: deps.retryDelayMs,
  });

  const streakUpdate = updateSourceStreaks(prevState, report);
  const brokenSources = selectConfirmedBrokenSources(
    report,
    streakUpdate.sourceStreaks,
    numEnv(env.SOURCE_ERROR_CONFIRM_RUNS, 2),
  );
  const siteStreakUpdate = updateSiteDownStreaks(prevState, siteResults);
  // Manual dry-run/force checks show live down sites immediately; scheduled alerts confirm across runs.
  const siteDownConfirmRuns = options.dryRun || options.force ? 1 : numEnv(env.SITE_DOWN_CONFIRM_RUNS, 2);

  const reportAgeHours = report
    ? Math.round(Math.max(0, (nowMs - Date.parse(report.generatedAt)) / 3_600_000) * 10) / 10
    : null;
  const reportStatus: PatrolSnapshot["reportStatus"] = {
    present: Boolean(report),
    generatedAt: report?.generatedAt ?? null,
    ageHours: reportAgeHours,
    stale: reportAgeHours !== null && reportAgeHours >= numEnv(env.REPORT_STALE_HOURS, 3),
    status: report?.status ?? null,
    failedStage: report?.failedStage ?? null,
    errorMessage: report?.errorMessage ?? null,
    runId: report?.runId ?? null,
    translate: report?.translate ?? null,
  };

  const rawDownSites = siteResults.filter((s) => s.issueType === "down" || s.issueType === "empty");
  const confirmedDownSites = rawDownSites.filter(
    (s) => (siteStreakUpdate.siteDownStreaks[s.id] ?? 0) >= siteDownConfirmRuns,
  );
  const pendingDownSites = rawDownSites.filter(
    (s) => (siteStreakUpdate.siteDownStreaks[s.id] ?? 0) < siteDownConfirmRuns,
  );

  const siteSummary: PatrolSnapshot["siteSummary"] = {
    checkedTotal: siteResults.length,
    downSites: confirmedDownSites,
    ...(pendingDownSites.length > 0 ? { pendingDownSites } : {}),
    staleSites: siteResults.filter((s) => s.issueType === "stale"),
  };

  // Unauthenticated GitHub API calls share Cloudflare egress IP rate limits; don't page on those.
  const hasToken = Boolean((env.GITHUB_TOKEN ?? "").trim());
  const ghForKeys =
    !hasToken && githubCron.apiError && /HTTP (403|429)/.test(githubCron.apiError)
      ? { ...githubCron, apiError: null }
      : githubCron;

  const anomalyKeys = buildAnomalyKeys({
    githubCron: ghForKeys,
    reportStatus,
    siteSummary,
    brokenSources,
    cronFailureThreshold: numEnv(env.CRON_CONSECUTIVE_FAILURES, 2),
    cronSilenceHours: numEnv(env.CRON_SILENCE_HOURS, 2),
    cronStuckHours: numEnv(env.CRON_STUCK_HOURS, 3.5),
  });

  const snapshot: PatrolSnapshot = {
    checkedAt: now.toISOString(),
    healthy: anomalyKeys.length === 0,
    anomalyKeys,
    githubCron,
    reportStatus,
    siteSummary,
    brokenSources,
  };

  const decision = decidePatrolAlert(anomalyKeys, prevState, nowMs);

  if (options.dryRun) {
    return { checked: true, sent: false, reason: "dry_run", snapshot, aiDiagnosis: null };
  }

  // Streak bookkeeping is persisted independently of alerting, otherwise a streak could never reach 2.
  let nextState: PatrolState = {
    ...prevState,
    lastSeenReportAt: streakUpdate.lastSeenReportAt,
    sourceStreaks: streakUpdate.sourceStreaks,
    siteDownStreaks: siteStreakUpdate.siteDownStreaks,
  };
  let stateChanged = streakUpdate.changed || siteStreakUpdate.changed;

  if (decision.shouldClearAlertState) {
    nextState = { ...nextState, lastAlertedAt: null, lastAlertedKeys: [] };
    stateChanged = true;
  }

  const shouldDeliver = options.force ? !snapshot.healthy : decision.shouldSend;
  let sent = false;
  let reason: PatrolRunResult["reason"] = decision.reason;
  let aiDiagnosis: PatrolRunResult["aiDiagnosis"] = null;

  if (shouldDeliver) {
    aiDiagnosis = await diagnoseWithAi(env, snapshot, fetchFn);
    const mail = buildAlertEmail({
      snapshot,
      isReminder: options.force ? false : decision.isReminder,
      newKeyCount: options.force ? anomalyKeys.length : decision.newKeys.length,
      ai: aiDiagnosis,
    });
    const res = await sendAlertEmail(env, mail);
    if (res.sent) {
      sent = true;
      if (options.force && !decision.shouldSend) reason = "new_anomalies";
      nextState = {
        ...nextState,
        lastAlertedAt: now.toISOString(),
        lastAlertedKeys: anomalyKeys.slice(0, MAX_STATE_KEYS),
      };
      stateChanged = true;
    } else {
      reason = "mail_failed";
    }
  }

  if (stateChanged) {
    await writeState(env, nextState);
  }

  return { checked: true, sent, reason, snapshot, aiDiagnosis };
}
