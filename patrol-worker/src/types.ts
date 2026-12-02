export interface Env {
  FEED_BUCKET: R2Bucket;
  EMAIL: SendEmail;

  ADMIN_EMAIL: string;
  FROM_EMAIL: string;
  FROM_NAME?: string;
  GITHUB_REPO: string;
  GITHUB_WORKFLOW: string;
  OPENROUTER_BASE_URL?: string;
  OPENROUTER_TRIAGE_MODELS?: string;

  CRON_CONSECUTIVE_FAILURES?: string;
  CRON_SILENCE_HOURS?: string;
  CRON_STUCK_HOURS?: string;
  STALE_HOURS_INDEX?: string;
  STALE_HOURS_DEFAULT?: string;
  STALE_HOURS_SLOW?: string;
  SOURCE_ERROR_CONFIRM_RUNS?: string;
  SITE_DOWN_CONFIRM_RUNS?: string;
  REPORT_STALE_HOURS?: string;

  /** Secrets set via `wrangler secret put` */
  GITHUB_TOKEN?: string;
  OPENROUTER_API_KEY?: string;
  PATROL_TRIGGER_SECRET?: string;
}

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

export interface PatrolState {
  lastAlertedAt: string | null;
  lastAlertedKeys: string[];
  lastSeenReportAt: string | null;
  /** Consecutive distinct health-reports where a source errored or returned 0 raw items */
  sourceStreaks: Record<string, number>;
  /** Consecutive patrol runs where a site was down or empty */
  siteDownStreaks: Record<string, number>;
}

export interface GitHubCronCheckResult {
  checked: boolean;
  apiError: string | null;
  latestRunAt: string | null;
  latestRunUrl: string | null;
  latestRunStatus: string | null;
  latestRunConclusion: string | null;
  consecutiveFailures: number;
  silenceHours: number | null;
  stuckRunHours: number | null;
  stuckRunUrl: string | null;
  failedRunUrl: string | null;
  failedSteps: string[];
}

export interface SiteCheckResult {
  id: string;
  feedUrl: string;
  tier: "index" | "default" | "slow";
  externallyPublished: boolean;
  ok: boolean;
  issueType: "ok" | "down" | "empty" | "stale";
  httpStatus: number | null;
  itemCount: number;
  latestBuildTime: string | null;
  maxItemPublishedAt: string | null;
  ageHours: number | null;
  thresholdHours: number;
  error: string | null;
}

export interface ConfirmedBrokenSource {
  key: string;
  sourceId: string;
  sourceName: string;
  url: string;
  sites: string[];
  streak: number;
  rawCount: number;
  error: string | null;
}

export interface PatrolSnapshot {
  checkedAt: string;
  healthy: boolean;
  anomalyKeys: string[];
  githubCron: GitHubCronCheckResult;
  reportStatus: {
    present: boolean;
    generatedAt: string | null;
    ageHours: number | null;
    stale: boolean;
    status: "ok" | "failed" | null;
    failedStage: string | null;
    errorMessage: string | null;
    runId: string | null;
    translate: TranslateHealthSummary | null;
  };
  siteSummary: {
    checkedTotal: number;
    downSites: SiteCheckResult[];
    pendingDownSites?: SiteCheckResult[];
    staleSites: SiteCheckResult[];
  };
  brokenSources: ConfirmedBrokenSource[];
}

export interface PatrolDecision {
  shouldSend: boolean;
  isReminder: boolean;
  shouldClearAlertState: boolean;
  newKeys: string[];
  reason:
    | "healthy"
    | "new_anomalies"
    | "burst_cooldown"
    | "daily_reminder"
    | "already_alerted";
}

export interface AiDiagnosis {
  available: boolean;
  model?: string;
  summary?: string;
  likelyRootCause?: string;
  suggestedActions?: string[];
  error?: string;
}

export interface PatrolRunResult {
  checked: boolean;
  sent: boolean;
  reason:
    | PatrolDecision["reason"]
    | "dry_run"
    | "mail_failed";
  snapshot: PatrolSnapshot;
  aiDiagnosis: AiDiagnosis | null;
}
