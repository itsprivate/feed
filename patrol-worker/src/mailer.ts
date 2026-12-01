import type { AiDiagnosis, Env, PatrolSnapshot } from "./types";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtBj(iso: string | null | undefined): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t + 8 * 3_600_000).toISOString().replace("T", " ").slice(0, 16) + " (北京)";
}

export interface AlertEmail {
  subject: string;
  html: string;
  text: string;
}

export function buildAlertEmail(params: {
  snapshot: PatrolSnapshot;
  isReminder: boolean;
  newKeyCount: number;
  ai: AiDiagnosis | null;
}): AlertEmail {
  const { snapshot: s, isReminder, newKeyCount, ai } = params;
  const gh = s.githubCron;
  const rep = s.reportStatus;

  const tags: string[] = [];
  if (gh.consecutiveFailures > 0 && s.anomalyKeys.includes("cron:consecutive_failures")) {
    tags.push(`构建连续失败 ${gh.consecutiveFailures} 次`);
  }
  if (s.anomalyKeys.includes("cron:silent")) tags.push(`构建 ${gh.silenceHours}h 未运行`);
  if (s.anomalyKeys.includes("cron:stuck_run")) tags.push(`构建卡住 ${gh.stuckRunHours}h`);
  if (s.anomalyKeys.includes("pipeline:source_failed")) tags.push(`${rep.failedStage ?? "pipeline"} 阶段失败`);
  if (s.siteSummary.downSites.length > 0) tags.push(`${s.siteSummary.downSites.length} 站不可访问`);
  if (s.siteSummary.staleSites.length > 0) tags.push(`${s.siteSummary.staleSites.length} 站断更`);
  if (s.brokenSources.length > 0) tags.push(`${s.brokenSources.length} 个数据源异常`);
  if (s.anomalyKeys.includes("cron:api_error")) tags.push("GitHub API 异常");

  const prefix = isReminder ? "Buzzing 异常未恢复" : "Buzzing 异常巡检";
  const subject = `[${prefix}] ${tags.join(" · ") || `${s.anomalyKeys.length} 项异常`}`;

  const html: string[] = [];
  const text: string[] = [];
  const section = (title: string, rows: string[], textRows: string[]) => {
    if (rows.length === 0) return;
    html.push(
      `<div style="margin:0 0 16px 0;"><div style="font-size:13px;font-weight:600;margin-bottom:6px;">${escapeHtml(title)}</div>` +
        `<div style="border:1px solid #e7e5e4;border-radius:8px;overflow:hidden;">${rows
          .map((r, i) => `<div style="padding:8px 12px;background:#fafaf9;font-size:12.5px;${i ? "border-top:1px solid #e7e5e4;" : ""}">${r}</div>`)
          .join("")}</div></div>`,
    );
    text.push(`${title}\n${textRows.map((r) => `- ${r}`).join("\n")}`);
  };
  const link = (url: string | null, label: string) =>
    url ? `<a href="${escapeHtml(url)}" style="color:#57534e;">${escapeHtml(label)}</a>` : escapeHtml(label);

  if (ai?.available && (ai.summary || ai.likelyRootCause)) {
    const rows: string[] = [];
    const trows: string[] = [];
    if (ai.summary) { rows.push(`<b>${escapeHtml(ai.summary)}</b>`); trows.push(ai.summary); }
    if (ai.likelyRootCause) { rows.push(escapeHtml(ai.likelyRootCause)); trows.push(`根因：${ai.likelyRootCause}`); }
    for (const a of ai.suggestedActions ?? []) { rows.push(`→ ${escapeHtml(a)}`); trows.push(`建议：${a}`); }
    section(`AI 诊断${ai.model ? `（${ai.model}）` : ""}，仅供参考`, rows, trows);
  }

  {
    const rows: string[] = [];
    const trows: string[] = [];
    if (gh.apiError) { rows.push(`GitHub API 异常：${escapeHtml(gh.apiError)}`); trows.push(`GitHub API 异常：${gh.apiError}`); }
    if (s.anomalyKeys.includes("cron:consecutive_failures")) {
      const steps = gh.failedSteps.length ? `；失败步骤：${gh.failedSteps.join("，")}` : "";
      rows.push(`cron.yml 连续失败 <b>${gh.consecutiveFailures}</b> 次${escapeHtml(steps)} · ${link(gh.failedRunUrl, "查看最近失败运行")}`);
      trows.push(`cron.yml 连续失败 ${gh.consecutiveFailures} 次${steps} ${gh.failedRunUrl ?? ""}`);
    }
    if (s.anomalyKeys.includes("cron:silent")) {
      rows.push(`最近一次运行在 ${escapeHtml(fmtBj(gh.latestRunAt))}，已 <b>${gh.silenceHours}h</b> 没有新运行（调度器 repository_dispatch 可能停了）`);
      trows.push(`最近一次运行 ${fmtBj(gh.latestRunAt)}，已 ${gh.silenceHours}h 无新运行`);
    }
    if (s.anomalyKeys.includes("cron:stuck_run")) {
      rows.push(`有运行已持续 <b>${gh.stuckRunHours}h</b> · ${link(gh.stuckRunUrl, "查看")}`);
      trows.push(`有运行已持续 ${gh.stuckRunHours}h ${gh.stuckRunUrl ?? ""}`);
    }
    section("GitHub Actions 构建", rows, trows);
  }

  {
    const rows: string[] = [];
    const trows: string[] = [];
    if (s.anomalyKeys.includes("pipeline:source_failed")) {
      rows.push(`最近一次 pipeline 在 <b>${escapeHtml(rep.failedStage ?? "?")}</b> 阶段失败：${escapeHtml(rep.errorMessage ?? "")}`);
      trows.push(`pipeline 在 ${rep.failedStage} 阶段失败：${rep.errorMessage ?? ""}`);
    }
    if (rep.translate && (rep.translate.remainingFormated > 0 || rep.translate.abortError)) {
      const t = rep.translate;
      const line = `翻译：本次 API 翻译 ${t.apiTranslated}，失败 ${t.failed}，积压未翻译 ${t.remainingFormated}${t.abortError ? `；中止原因：${t.abortError}` : ""}`;
      rows.push(escapeHtml(line));
      trows.push(line);
    }
    if (s.anomalyKeys.includes("pipeline:report_stale")) {
      rows.push(`健康报告已 ${rep.ageHours}h 未更新（生成于 ${escapeHtml(fmtBj(rep.generatedAt))}）`);
      trows.push(`健康报告已 ${rep.ageHours}h 未更新`);
    }
    section("Pipeline 健康报告", rows, trows);
  }

  section(
    "站点不可访问",
    s.siteSummary.downSites.map((x) => `${link(x.feedUrl, x.id)}：${escapeHtml(x.error ?? `HTTP ${x.httpStatus}`)}`),
    s.siteSummary.downSites.map((x) => `${x.id}: ${x.error ?? `HTTP ${x.httpStatus}`} (${x.feedUrl})`),
  );
  section(
    "站点断更",
    s.siteSummary.staleSites.map(
      (x) => `${link(x.feedUrl.replace(/\/feed\.json$/, "/"), x.id)}：已 <b>${x.ageHours ?? "?"}h</b> 未更新（阈值 ${x.thresholdHours}h，最近内容 ${escapeHtml(fmtBj(x.maxItemPublishedAt))}）`,
    ),
    s.siteSummary.staleSites.map((x) => `${x.id}: ${x.ageHours ?? "?"}h 未更新（阈值 ${x.thresholdHours}h）`),
  );
  section(
    "数据源抓取异常（连续多次）",
    s.brokenSources.map(
      (x) => `<b>${escapeHtml(x.sourceId)}</b>（${escapeHtml(x.sourceName)} → ${escapeHtml(x.sites.join(", "))}）连续 ${x.streak} 次：${escapeHtml(x.error ?? "")}<br/><span style="color:#78736a;">${escapeHtml(x.url)}</span>`,
    ),
    s.brokenSources.map((x) => `${x.sourceId} (${x.sourceName} → ${x.sites.join(", ")}) 连续 ${x.streak} 次: ${x.error ?? ""} ${x.url}`),
  );

  const intro = isReminder
    ? "以下异常仍未恢复（每 24 小时提醒一次，恢复后自动静默）："
    : `巡检发现 ${newKeyCount} 项新增异常（当前共 ${s.anomalyKeys.length} 项；一切正常时不会发邮件）：`;

  const htmlBody = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"/></head>
<body style="margin:0;padding:28px 14px;background:#f8f7f4;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;color:#1f1e1c;line-height:1.6;">
<div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #e6e4df;border-radius:8px;padding:24px;">
<div style="font-size:14px;font-weight:600;margin-bottom:14px;">Buzzing Patrol</div>
<p style="margin:0 0 14px 0;font-size:14px;font-weight:600;">${escapeHtml(intro)}</p>
${html.join("\n")}
<div style="margin-top:18px;padding-top:12px;border-top:1px solid #eeece7;font-size:12px;color:#8a857d;">巡检时间 ${escapeHtml(fmtBj(s.checkedAt))} · 共检查 ${s.siteSummary.checkedTotal} 个站点</div>
</div></body></html>`;

  return {
    subject: subject.slice(0, 200),
    html: htmlBody,
    text: `${intro}\n\n${text.join("\n\n")}\n\n巡检时间 ${fmtBj(s.checkedAt)}\n`,
  };
}

export async function sendAlertEmail(env: Env, mail: AlertEmail): Promise<{ sent: boolean; error?: string }> {
  try {
    await env.EMAIL.send({
      to: env.ADMIN_EMAIL,
      from: { email: env.FROM_EMAIL, name: env.FROM_NAME || "Buzzing Patrol" },
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    });
    return { sent: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[patrol] email send failed:", msg);
    return { sent: false, error: msg };
  }
}
