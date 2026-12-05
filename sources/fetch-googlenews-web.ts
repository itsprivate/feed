import { puppeteer } from "../puppeteer_deps.ts";
import * as cheerio from "npm:cheerio@^1";
import log from "../log.ts";
import { requestWithOptions } from "../util.ts";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ARTICLE_WAIT_SELECTOR =
  'a[href^="./read/"], a[href^="./articles/"], a[href^="./article"], article';

const DEFAULT_MAX_PUPPETEER_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 3000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30000;
const DEFAULT_SELECTOR_TIMEOUT_MS = 5000;

export interface GoogleNewsWebArticle {
  title: string;
  link: string;
  image: string;
  source: string;
  datetime: string;
  time: string;
  articleType: string;
  _id?: string;
  _url?: string;
}

export interface ScrapeAttemptResult {
  articles: GoogleNewsWebArticle[];
  status: number | null;
  finalUrl: string;
  title: string;
  htmlLength: number;
}

export interface FetchGoogleNewsWebOptions {
  maxPuppeteerAttempts?: number;
  retryDelayMs?: number;
  navigationTimeoutMs?: number;
  selectorTimeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  scrapeOnceFn?: (url: string, attempt: number) => Promise<ScrapeAttemptResult>;
  httpFallbackFn?: (url: string) => Promise<ScrapeAttemptResult>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split("?")[0];
  }
}

function normalizeGoogleNewsHref(rawHref?: string): string {
  if (!rawHref) return "";
  if (rawHref.startsWith("./")) {
    return rawHref.replace("./", "https://news.google.com/");
  }
  if (rawHref.startsWith("/")) {
    return `https://news.google.com${rawHref}`;
  }
  return rawHref;
}

function safeToIsoString(raw?: string): string {
  if (!raw) return "";
  const date = new Date(raw);
  return isNaN(date.getTime()) ? "" : date.toISOString();
}

function buildConsentCookieValue(): string {
  const today = new Date().toISOString().split("T")[0].replace(/-/g, "");
  return `YES+cb.${today}-04-p0.en-GB+FX+667`;
}

function buildConsentCookie() {
  return {
    name: "CONSENT",
    value: buildConsentCookieValue(),
    domain: ".google.com",
  };
}

function isRateLimitedOrBlockedResult(result: ScrapeAttemptResult): boolean {
  if (result.status === 429 || result.status === 503) {
    return true;
  }
  try {
    const parsed = new URL(result.finalUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      pathname.startsWith("/sorry") ||
      host === "consent.google.com"
    ) {
      return true;
    }
  } catch {
    // ignore malformed URL
  }
  return false;
}

function extractPageTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return "";
  return match[1].replace(/\s+/g, " ").trim().slice(0, 120);
}

export function parseGoogleNewsWebHtml(html: string): GoogleNewsWebArticle[] {
  const $ = cheerio.load(html);
  const results: GoogleNewsWebArticle[] = [];

  // New structure: anchor on title links
  let titleLinks = $('a[href^="./read/"]').filter(function () {
    // @ts-ignore: cheerio this context
    return $(this).text().trim().length > 0;
  });
  if (titleLinks.length === 0) {
    titleLinks = $('a[href^="./articles/"]').filter(function () {
      // @ts-ignore: cheerio this context
      return $(this).text().trim().length > 0;
    });
  }

  if (titleLinks.length > 0) {
    titleLinks.each(function () {
      // @ts-ignore: cheerio this context
      const titleEl = $(this);
      const title = titleEl.text().trim();
      const link = normalizeGoogleNewsHref(titleEl.attr("href"));

      // Walk up to find container (ancestor with <time>)
      let container = titleEl.parent();
      for (let depth = 0; depth < 6; depth++) {
        if (container.find("time[datetime]").length) break;
        container = container.parent();
      }

      const source = container
        .find("div[data-n-tid]")
        .filter(function () {
          // @ts-ignore: cheerio this context
          return !$(this).find("div[data-n-tid]").length;
        })
        .first()
        .text()
        .trim();
      const timeEl = container.find("time[datetime]").first();
      const imgEl = container
        .find('img[src*="/api/attachments/"]')
        .first();
      const image = imgEl.attr("src") ||
        container.find("figure img").attr("src") ||
        "";

      results.push({
        title,
        link,
        image: image.startsWith("/")
          ? `https://news.google.com${image}`
          : image,
        source,
        datetime: safeToIsoString(timeEl.attr("datetime")),
        time: timeEl.text().trim(),
        articleType: "topic",
      });
    });
  } else {
    // Fallback: old structure with <article> tags
    const articles = $("article");
    articles.each(function () {
      // @ts-ignore: cheerio this context
      const el = $(this);
      const link = normalizeGoogleNewsHref(
        el.find('a[href^="./article"]')?.attr("href") ||
          el.find('a[href^="./read"]')?.attr("href"),
      );
      const srcset = el
        .find("figure")
        .find("img")
        .attr("srcset")
        ?.split(" ");
      const image = srcset && srcset.length
        ? srcset[srcset.length - 2]
        : el.find("figure").find("img").attr("src");

      const title = el.find("h4").text() ||
        el.find("div > div + div > div a").text() ||
        el.find('a[target="_blank"]').text() ||
        "";

      results.push({
        title: title.trim(),
        link,
        image: image?.startsWith("/")
          ? `https://news.google.com${image}`
          : image || "",
        source: el.find("div[data-n-tid]").text() || "",
        datetime: safeToIsoString(
          el.find("div:last-child time")?.attr("datetime"),
        ),
        time: el.find("div:last-child time").text() || "",
        articleType: "regular",
      });
    });
  }

  return results.filter((r) => r.title);
}

async function launchBrowser() {
  const args = ["--no-sandbox", "--disable-setuid-sandbox"];
  const envExecutable = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
  if (envExecutable) {
    return await puppeteer.launch({
      headless: true,
      executablePath: envExecutable,
      args,
    });
  }

  try {
    return await puppeteer.launch({
      headless: true,
      args,
    });
  } catch (err) {
    const candidates = Deno.build.os === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];
    for (const candidate of candidates) {
      try {
        const stat = await Deno.stat(candidate);
        if (stat.isFile) {
          log.debug(
            `Puppeteer bundled Chrome not found, falling back to ${candidate}`,
          );
          return await puppeteer.launch({
            headless: true,
            executablePath: candidate,
            args,
          });
        }
      } catch {
        // try next candidate
      }
    }
    throw err;
  }
}

async function scrapeOnceWithBrowser(
  // deno-lint-ignore no-explicit-any
  browser: any,
  url: string,
  navigationTimeoutMs: number,
  selectorTimeoutMs: number,
): Promise<ScrapeAttemptResult> {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1366, height: 768 });
    await page.setUserAgent(DEFAULT_USER_AGENT);
    await page.setRequestInterception(true);
    // deno-lint-ignore no-explicit-any
    page.on("request", (request: any) => {
      if (!request.isNavigationRequest()) {
        request.continue().catch(() => {});
        return;
      }
      const headers = {
        ...request.headers(),
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Upgrade-Insecure-Requests": "1",
        Referer: "https://www.google.com/",
      };
      request.continue({ headers }).catch(() => {});
    });

    await page.setCookie(buildConsentCookie());

    const response = await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: navigationTimeoutMs,
    });

    try {
      const rejectBtn = await page.$(`[aria-label="Reject all"]`);
      if (rejectBtn) {
        await Promise.all([
          page.click(`[aria-label="Reject all"]`),
          page.waitForNavigation({
            waitUntil: "networkidle2",
            timeout: navigationTimeoutMs,
          }),
        ]);
      }
    } catch (_err) {
      // ignore consent dialog errors
    }

    const status: number | null = response?.status() ?? null;
    const currentUrl: string = page.url();
    const preliminaryResult: ScrapeAttemptResult = {
      articles: [],
      status,
      finalUrl: currentUrl,
      title: "",
      htmlLength: 0,
    };

    if (
      (status === null || (status >= 200 && status < 400)) &&
      !isRateLimitedOrBlockedResult(preliminaryResult)
    ) {
      await page
        .waitForSelector(ARTICLE_WAIT_SELECTOR, { timeout: selectorTimeoutMs })
        .catch(() => {});
    }

    const content: string = await page.content();
    const articles = parseGoogleNewsWebHtml(content);

    return {
      articles,
      status,
      finalUrl: page.url(),
      title: extractPageTitle(content),
      htmlLength: content.length,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function defaultHttpFallback(url: string): Promise<ScrapeAttemptResult> {
  const response = await requestWithOptions(
    url,
    {
      headers: {
        cookie: `CONSENT=${buildConsentCookieValue()}`,
        referer: "https://www.google.com/",
      },
    },
    {
      allowProxyFallback: true,
      preferProxy: true,
      googleCookie: "",
    },
  );
  const html = await response.text();
  const articles = parseGoogleNewsWebHtml(html);
  return {
    articles,
    status: response.status,
    finalUrl: response.url || url,
    title: extractPageTitle(html),
    htmlLength: html.length,
  };
}

function logEmptyScrapeDiagnostics(
  phase: string,
  result: ScrapeAttemptResult,
): void {
  log.warn(
    `Google News web ${phase} returned 0 articles (status=${
      result.status ?? "unknown"
    }, url=${sanitizeUrlForLog(result.finalUrl)}, title=${
      JSON.stringify(result.title)
    }, htmlLength=${result.htmlLength})`,
  );
}

export async function fetchGoogleNewsWeb(
  url: string,
  options: FetchGoogleNewsWebOptions = {},
): Promise<GoogleNewsWebArticle[]> {
  const maxAttempts = Math.max(
    1,
    options.maxPuppeteerAttempts ?? DEFAULT_MAX_PUPPETEER_ATTEMPTS,
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  );
  const navigationTimeoutMs = options.navigationTimeoutMs ??
    DEFAULT_NAVIGATION_TIMEOUT_MS;
  const selectorTimeoutMs = options.selectorTimeoutMs ??
    DEFAULT_SELECTOR_TIMEOUT_MS;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const httpFallbackFn = options.httpFallbackFn ?? defaultHttpFallback;

  log.info(`Scraping Google News from: ${url}`);

  let httpFallbackTried = false;
  const tryHttpFallback = async (): Promise<GoogleNewsWebArticle[] | null> => {
    if (httpFallbackTried) return null;
    httpFallbackTried = true;
    try {
      const fallbackResult = await httpFallbackFn(url);
      if (fallbackResult.articles.length > 0) {
        log.info(
          `Recovered ${fallbackResult.articles.length} articles from Google News via HTTP fallback`,
        );
        return fallbackResult.articles;
      }
      logEmptyScrapeDiagnostics("http-fallback", fallbackResult);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`Google News web HTTP fallback failed: ${msg}`);
      return null;
    }
  };

  // deno-lint-ignore no-explicit-any
  let browser: any = null;
  let lastError: unknown = null;
  let gotValidResponse = false;

  try {
    const scrapeOnce = options.scrapeOnceFn
      ? options.scrapeOnceFn
      : async (targetUrl: string, _attempt: number) => {
        if (!browser) {
          browser = await launchBrowser();
        }
        return await scrapeOnceWithBrowser(
          browser,
          targetUrl,
          navigationTimeoutMs,
          selectorTimeoutMs,
        );
      };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1 && retryDelayMs > 0) {
        log.warn(
          `Retrying Google News web scrape in ${retryDelayMs}ms (attempt ${attempt}/${maxAttempts})`,
        );
        await sleepFn(retryDelayMs);
      }

      try {
        const result = await scrapeOnce(url, attempt);
        gotValidResponse = true;
        if (result.articles.length > 0) {
          log.info(
            `Scraped ${result.articles.length} articles from Google News`,
          );
          return result.articles;
        }

        logEmptyScrapeDiagnostics(
          `attempt ${attempt}/${maxAttempts}`,
          result,
        );

        // If the runner IP hit 429/503/sorry/consent, try proxy-preferred HTTP
        // fallback right away before waiting on another direct Puppeteer attempt.
        if (isRateLimitedOrBlockedResult(result)) {
          const recovered = await tryHttpFallback();
          if (recovered) {
            return recovered;
          }
        }
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(
          `Google News web attempt ${attempt}/${maxAttempts} failed: ${msg}`,
        );
      }
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  const recovered = await tryHttpFallback();
  if (recovered) {
    return recovered;
  }

  if (!gotValidResponse && lastError) {
    throw lastError;
  }

  log.info(`Scraped 0 articles from Google News`);
  return [];
}
