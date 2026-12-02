import assert from "node:assert/strict";
import { checkSite, summarizeFeed } from "../src/checks";
import {
  buildAnomalyKeys,
  createEmptyPatrolState,
  decidePatrolAlert,
  selectConfirmedBrokenSources,
  updateSiteDownStreaks,
  updateSourceStreaks,
} from "../src/decision";
import { runPatrol } from "../src/patrol";
import type { Env, PipelineHealthReport } from "../src/types";

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const NOW = new Date("2026-11-30T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function makeReport(overrides: Partial<PipelineHealthReport> = {}): PipelineHealthReport {
  return {
    schemaVersion: 1,
    generatedAt: hoursAgo(0.3),
    runId: "1",
    commitSha: "abc",
    status: "ok",
    failedStage: null,
    errorMessage: null,
    sources: [
      { key: "source-google-china::Google News China", sourceId: "source-google-china", sourceName: "Google News China", url: "https://news.google.com/topics/x", sites: ["china"], status: "ok", rawCount: 70, savedCount: 3 },
      { key: "source-sitemap-reuters::Reuters Sitemap", sourceId: "source-sitemap-reuters", sourceName: "Reuters Sitemap", url: "https://www.reuters.com/arc/outboundfeeds/news-sitemap/", sites: ["reutersnew"], status: "error", rawCount: 0, savedCount: 0, error: "Request failed: 401" },
      { key: "source-specindex::Spectator", sourceId: "source-specindex", sourceName: "Spectator", url: "", sites: ["breaking"], status: "skipped", rawCount: 0, savedCount: 0 },
    ],
    translate: { totalFiles: 10, apiTranslated: 10, cacheHit: 0, failed: 0, permanentFallback: 0, remainingFormated: 0 },
    activeSites: [
      { id: "www", feedUrl: "https://www.buzzing.cc/feed.json", tier: "index", externallyPublished: false, sources: [] },
      { id: "china", feedUrl: "https://china.buzzing.cc/feed.json", tier: "default", externallyPublished: false, sources: ["source-google-china"] },
      { id: "reutersnew", feedUrl: "https://reutersnew.buzzing.cc/feed.json", tier: "default", externallyPublished: false, sources: ["source-sitemap-reuters"] },
    ],
    ...overrides,
  };
}

class MemoryBucket {
  store = new Map<string, string>();
  puts = 0;
  async get(key: string) {
    const v = this.store.get(key);
    if (v === undefined) return null;
    return { json: async () => JSON.parse(v), text: async () => v };
  }
  async put(key: string, value: string) {
    this.puts++;
    this.store.set(key, value);
    return {};
  }
}

function makeEnv(bucket: MemoryBucket, sent: Array<{ subject: string; text: string }>, failMail = false): Env {
  return {
    FEED_BUCKET: bucket as unknown as R2Bucket,
    EMAIL: {
      send: async (msg: { subject: string; text: string }) => {
        if (failMail) throw new Error("mail down");
        sent.push({ subject: msg.subject, text: msg.text });
        return {};
      },
    } as unknown as SendEmail,
    ADMIN_EMAIL: "admin@example.com",
    FROM_EMAIL: "noreply@buzzing.cc",
    GITHUB_REPO: "itsprivate/feed",
    GITHUB_WORKFLOW: "cron.yml",
    OPENROUTER_API_KEY: "",
  };
}

function makeFetch(opts: {
  runs: Array<{ conclusion: string | null; status?: string; ageH: number }>;
  feedAgeH: Record<string, number>;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/actions/workflows/")) {
      return new Response(
        JSON.stringify({
          workflow_runs: opts.runs.map((r, i) => ({
            id: 100 + i,
            html_url: `https://github.com/itsprivate/feed/actions/runs/${100 + i}`,
            status: r.status ?? "completed",
            conclusion: r.conclusion,
            created_at: hoursAgo(r.ageH),
            run_started_at: hoursAgo(r.ageH),
            updated_at: hoursAgo(r.ageH),
            event: "repository_dispatch",
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/jobs")) {
      return new Response(
        JSON.stringify({ jobs: [{ name: "build", steps: [{ name: "throw if source failed", conclusion: "failure" }] }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const host = new URL(url).hostname.split(".")[0];
    const age = opts.feedAgeH[host];
    if (age === undefined) return new Response("not found", { status: 404 });
    // www items are in site-priority order, not chronological: newest is not first
    const items = [{ date_published: hoursAgo(age + 5) }, { date_published: hoursAgo(age) }];
    return new Response(JSON.stringify({ _latest_build_time: hoursAgo(age), items }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

async function main() {
  console.log("buzzing-patrol tests");

  await test("summarizeFeed takes max date_published (not items[0])", () => {
    const s = summarizeFeed({ items: [{ date_published: "2026-11-28T00:00:00Z" }, { date_published: "2026-11-29T00:00:00Z" }] });
    assert.equal(s.itemCount, 2);
    assert.equal(s.maxItemPublishedAt, "2026-11-29T00:00:00.000Z");
  });

  await test("source streaks only advance on a new report and ignore skipped sources", () => {
    const state = createEmptyPatrolState();
    const r1 = makeReport({ generatedAt: hoursAgo(1) });
    const u1 = updateSourceStreaks(state, r1);
    assert.equal(u1.changed, true);
    assert.equal(u1.sourceStreaks["source-sitemap-reuters::Reuters Sitemap"], 1);
    assert.equal(u1.sourceStreaks["source-specindex::Spectator"], undefined);

    const s2 = { ...state, ...u1 };
    const same = updateSourceStreaks(s2, r1);
    assert.equal(same.changed, false);
    assert.equal(same.sourceStreaks["source-sitemap-reuters::Reuters Sitemap"], 1);

    const u3 = updateSourceStreaks(s2, makeReport({ generatedAt: hoursAgo(0.5) }));
    assert.equal(u3.sourceStreaks["source-sitemap-reuters::Reuters Sitemap"], 2);
    const broken = selectConfirmedBrokenSources(makeReport(), u3.sourceStreaks, 2);
    assert.deepEqual(broken.map((b) => b.sourceId), ["source-sitemap-reuters"]);
  });

  await test("stale sites collapse to one key during an upstream outage", () => {
    const site = { id: "china", feedUrl: "", tier: "default" as const, externallyPublished: false, ok: false, issueType: "stale" as const, httpStatus: 200, itemCount: 1, latestBuildTime: null, maxItemPublishedAt: null, ageHours: 30, thresholdHours: 24, error: null };
    const gh = { checked: true, apiError: null, latestRunAt: null, latestRunUrl: null, latestRunStatus: null, latestRunConclusion: null, consecutiveFailures: 5, silenceHours: 0.2, stuckRunHours: null, stuckRunUrl: null, failedRunUrl: null, failedSteps: [] };
    const rep = { present: false, generatedAt: null, ageHours: null, stale: false, status: null, failedStage: null, errorMessage: null, runId: null, translate: null };
    const keys = buildAnomalyKeys({ githubCron: gh, reportStatus: rep, siteSummary: { checkedTotal: 2, downSites: [], staleSites: [site, { ...site, id: "hn" }] }, brokenSources: [], cronFailureThreshold: 2, cronSilenceHours: 2, cronStuckHours: 3.5 });
    assert.deepEqual(keys, ["cron:consecutive_failures", "site:stale_during_outage"]);
  });

  await test("decision: burst cooldown, already alerted, reminder, recovery", () => {
    const base = createEmptyPatrolState();
    const now = NOW.getTime();
    assert.equal(decidePatrolAlert(["a"], base, now).reason, "new_anomalies");
    const alerted = { ...base, lastAlertedAt: hoursAgo(0.5), lastAlertedKeys: ["a"] };
    assert.equal(decidePatrolAlert(["a", "b"], alerted, now).reason, "burst_cooldown");
    assert.equal(decidePatrolAlert(["a"], alerted, now).reason, "already_alerted");
    assert.equal(decidePatrolAlert(["a", "b"], { ...alerted, lastAlertedAt: hoursAgo(2) }, now).reason, "new_anomalies");
    assert.equal(decidePatrolAlert(["a"], { ...alerted, lastAlertedAt: hoursAgo(25) }, now).reason, "daily_reminder");
    const healthy = decidePatrolAlert([], alerted, now);
    assert.equal(healthy.reason, "healthy");
    assert.equal(healthy.shouldClearAlertState, true);
  });

  await test("e2e: today's outage (translate 401, cron failing) sends exactly one email, then stays quiet", async () => {
    const bucket = new MemoryBucket();
    bucket.store.set(
      "patrol/health-report.json",
      JSON.stringify(makeReport({
        status: "failed",
        failedStage: "translate",
        errorMessage: "translate fatal error (401), aborting immediately: token invalid.",
        translate: { totalFiles: 3032, apiTranslated: 0, cacheHit: 0, failed: 1, permanentFallback: 0, remainingFormated: 3032, abortError: "token invalid." },
      })),
    );
    const sent: Array<{ subject: string; text: string }> = [];
    const env = makeEnv(bucket, sent);
    const fetchFn = makeFetch({
      runs: [{ conclusion: "failure", ageH: 0.2 }, { conclusion: "cancelled", ageH: 0.4 }, { conclusion: "failure", ageH: 0.5 }, { conclusion: "success", ageH: 48 }],
      feedAgeH: { www: 47, china: 48, reutersnew: 700 },
    });

    const r1 = await runPatrol(env, {}, { fetchFn, now: NOW });
    assert.equal(r1.sent, true);
    assert.ok(r1.snapshot.anomalyKeys.includes("cron:consecutive_failures"));
    assert.ok(r1.snapshot.anomalyKeys.includes("pipeline:source_failed"));
    assert.ok(r1.snapshot.anomalyKeys.includes("site:stale_during_outage"));
    assert.equal(r1.snapshot.githubCron.consecutiveFailures, 2);
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /构建连续失败 2 次/);
    assert.match(sent[0].text, /translate/);

    const r2 = await runPatrol(env, {}, { fetchFn, now: new Date(NOW.getTime() + 30 * 60_000) });
    assert.equal(r2.sent, false);
    assert.equal(r2.reason, "already_alerted");
    assert.equal(sent.length, 1);
  });

  await test("e2e: healthy run sends nothing and clears previous alert state", async () => {
    const bucket = new MemoryBucket();
    bucket.store.set("patrol/health-report.json", JSON.stringify(makeReport({ sources: [] })));
    bucket.store.set("patrol/state.json", JSON.stringify({ lastAlertedAt: hoursAgo(3), lastAlertedKeys: ["cron:consecutive_failures"], lastSeenReportAt: null, sourceStreaks: {} }));
    const sent: Array<{ subject: string; text: string }> = [];
    const env = makeEnv(bucket, sent);
    const fetchFn = makeFetch({ runs: [{ conclusion: "success", ageH: 0.2 }], feedAgeH: { www: 0.3, china: 0.5, reutersnew: 1 } });
    const r = await runPatrol(env, {}, { fetchFn, now: NOW });
    assert.equal(r.snapshot.healthy, true);
    assert.equal(r.sent, false);
    assert.equal(sent.length, 0);
    const state = JSON.parse(bucket.store.get("patrol/state.json")!);
    assert.equal(state.lastAlertedAt, null);
    assert.deepEqual(state.lastAlertedKeys, []);
  });

  await test("e2e: mail failure keeps alert state unpersisted so next tick retries", async () => {
    const bucket = new MemoryBucket();
    const sent: Array<{ subject: string; text: string }> = [];
    const env = makeEnv(bucket, sent, true);
    const fetchFn = makeFetch({ runs: [{ conclusion: "success", ageH: 5 }], feedAgeH: { www: 0.3 } });
    const r = await runPatrol(env, {}, { fetchFn, now: NOW });
    assert.equal(r.reason, "mail_failed");
    assert.ok(r.snapshot.anomalyKeys.includes("cron:silent"));
    const raw = bucket.store.get("patrol/state.json");
    if (raw) assert.equal(JSON.parse(raw).lastAlertedAt, null);
  });

  await test("checkSite: timeout during body read retries and reports real timeout error (not invalid JSON)", async () => {
    const bucket = new MemoryBucket();
    const env = makeEnv(bucket, []);
    const site = { id: "bloombergnew", feedUrl: "https://bbg.buzzing.cc/feed.json", tier: "default" as const, externallyPublished: true, sources: [] };
    let calls = 0;
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      calls++;
      urls.push(String(input));
      return {
        ok: true,
        status: 200,
        text: async () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
      } as unknown as Response;
    }) as typeof fetch;

    const res = await checkSite(env, site, NOW.getTime(), fetchFn, { retryDelayMs: 0 });
    assert.equal(calls, 2);
    assert.notEqual(urls[0], urls[1]);
    assert.equal(res.issueType, "down");
    assert.equal(res.error, "The operation was aborted due to timeout");
  });

  await test("checkSite: truncated JSON on attempt 0 retries and recovers on attempt 1", async () => {
    const bucket = new MemoryBucket();
    const env = makeEnv(bucket, []);
    const site = { id: "bloombergnew", feedUrl: "https://bbg.buzzing.cc/feed.json", tier: "default" as const, externallyPublished: true, sources: [] };
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      if (calls === 1) {
        return new Response('{"items":[{"date_published":"2026-11-30', { status: 200 });
      }
      return new Response(JSON.stringify({ _latest_build_time: hoursAgo(0.1), items: [{ date_published: hoursAgo(0.1) }] }), { status: 200 });
    }) as typeof fetch;

    const res = await checkSite(env, site, NOW.getTime(), fetchFn, { retryDelayMs: 0 });
    assert.equal(calls, 2);
    assert.equal(res.ok, true);
    assert.equal(res.issueType, "ok");
  });

  await test("e2e: single-tick transient site:down records streak without alerting, alerts only on 2nd consecutive tick", async () => {
    const bucket = new MemoryBucket();
    bucket.store.set("patrol/health-report.json", JSON.stringify(makeReport({ sources: [] })));
    const sent: Array<{ subject: string; text: string }> = [];
    const env = makeEnv(bucket, sent);
    const downFetch = makeFetch({ runs: [{ conclusion: "success", ageH: 0.2 }], feedAgeH: { www: 0.3, china: 0.5 } });

    // Tick 1: reutersnew returns 404 (down) -> streak=1, no email yet, state persisted
    const r1 = await runPatrol(env, {}, { fetchFn: downFetch, now: NOW, retryDelayMs: 0 });
    assert.equal(r1.sent, false);
    assert.equal(r1.snapshot.healthy, true);
    assert.equal(r1.snapshot.siteSummary.downSites.length, 0);
    assert.deepEqual(r1.snapshot.siteSummary.pendingDownSites?.map((s) => s.id), ["reutersnew"]);
    const state1 = JSON.parse(bucket.store.get("patrol/state.json")!);
    assert.deepEqual(state1.siteDownStreaks, { reutersnew: 1 });

    // Dry-run status check still exposes live failure immediately
    const dry = await runPatrol(env, { dryRun: true }, { fetchFn: downFetch, now: NOW, retryDelayMs: 0 });
    assert.equal(dry.snapshot.healthy, false);
    assert.deepEqual(dry.snapshot.siteSummary.downSites.map((s) => s.id), ["reutersnew"]);

    // Tick 2: still down -> streak=2, confirmed and emailed
    const r2 = await runPatrol(env, {}, { fetchFn: downFetch, now: new Date(NOW.getTime() + 30 * 60_000), retryDelayMs: 0 });
    assert.equal(r2.sent, true);
    assert.equal(sent.length, 1);
    assert.deepEqual(r2.snapshot.anomalyKeys, ["site:down:reutersnew"]);
    const state2 = JSON.parse(bucket.store.get("patrol/state.json")!);
    assert.deepEqual(state2.siteDownStreaks, { reutersnew: 2 });

    // Tick 3: recovered -> streaks & alert state clear
    const okFetch = makeFetch({ runs: [{ conclusion: "success", ageH: 0.2 }], feedAgeH: { www: 0.3, china: 0.5, reutersnew: 0.5 } });
    const r3 = await runPatrol(env, {}, { fetchFn: okFetch, now: new Date(NOW.getTime() + 60 * 60_000), retryDelayMs: 0 });
    assert.equal(r3.snapshot.healthy, true);
    assert.equal(r3.sent, false);
    const state3 = JSON.parse(bucket.store.get("patrol/state.json")!);
    assert.deepEqual(state3.siteDownStreaks, {});
    assert.deepEqual(state3.lastAlertedKeys, []);
    assert.equal(updateSiteDownStreaks(state3, []).changed, false);
  });

  console.log(`\n${passed} passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
