import { puppeteer } from "../puppeteer_deps.ts";
import log from "../log.ts";

const GOOGLE_INTERMEDIATE_SUFFIXES = [
  "google.com",
  "gstatic.com",
  "googleusercontent.com",
  "googleapis.com",
  "googletagmanager.com",
  "doubleclick.net",
];

const IGNORED_RESOURCE_TYPES = new Set([
  "image",
  "stylesheet",
  "font",
  "media",
]);

export interface ResolveGoogleNewsUrlsOptions {
  concurrency?: number;
  timeoutMs?: number;
  batchDelayMs?: number;
  cache?: Map<string, string>;
}

export function isGoogleIntermediateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return GOOGLE_INTERMEDIATE_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`),
  );
}

export function isGoogleNewsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() !== "news.google.com") {
      return false;
    }
    return (
      u.pathname.startsWith("/rss/articles/") ||
      u.pathname.startsWith("/articles/") ||
      u.pathname.startsWith("/read/")
    );
  } catch {
    return false;
  }
}

export function isResolvedPublisherUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return false;
    }
    return !isGoogleIntermediateHost(u.hostname);
  } catch {
    return false;
  }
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
    // Fallback to system Chrome on macOS / Linux for local dev when Puppeteer's
    // bundled Chrome hasn't been installed yet.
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

function buildConsentCookie() {
  const today = new Date().toISOString().split("T")[0].replace(/-/g, "");
  return {
    name: "CONSENT",
    value: `YES+cb.${today}-04-p0.en-GB+FX+667`,
    domain: ".google.com",
  };
}

// deno-lint-ignore no-explicit-any
async function resolveSingleUrl(
  browser: any,
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  // deno-lint-ignore no-explicit-any
  let page: any;
  let resolved: string | null = null;
  let resolveWaiter: ((value: string | null) => void) | null = null;
  const resolvedPromise = new Promise<string | null>((resolve) => {
    resolveWaiter = resolve;
  });
  const markResolved = (candidate: string) => {
    if (!resolved) {
      resolved = candidate;
      resolveWaiter?.(candidate);
    }
  };

  try {
    page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    );
    await page.setCookie(buildConsentCookie());
    await page.setRequestInterception(true);

    // deno-lint-ignore no-explicit-any
    page.on("request", (req: any) => {
      const reqUrl: string = req.url();
      const frame = req.frame();
      if (
        req.isNavigationRequest() &&
        (!frame || frame === page.mainFrame()) &&
        isResolvedPublisherUrl(reqUrl)
      ) {
        markResolved(reqUrl);
        req.abort().catch(() => {});
        return;
      }
      if (IGNORED_RESOURCE_TYPES.has(req.resourceType())) {
        req.abort().catch(() => {});
        return;
      }
      req.continue().catch(() => {});
    });

    // deno-lint-ignore no-explicit-any
    page.on("framenavigated", (frame: any) => {
      if (frame === page.mainFrame()) {
        const frameUrl: string = frame.url();
        if (isResolvedPublisherUrl(frameUrl)) {
          markResolved(frameUrl);
        }
      }
    });

    const gotoPromise = page
      .goto(url, { waitUntil: "networkidle2", timeout: timeoutMs })
      .then(() => null)
      .catch(() => null);

    let graceTimer: number | undefined;
    try {
      // Wait for redirect capture; if goto finishes before Google's async JS
      // redirect fires, allow a short grace window for the navigation to start.
      await Promise.race([
        resolvedPromise,
        gotoPromise.then(
          () =>
            new Promise<null>((resolve) => {
              if (resolved) {
                resolve(null);
                return;
              }
              graceTimer = setTimeout(
                () => resolve(null),
                Math.min(3000, timeoutMs),
              );
            }),
        ),
      ]);
    } finally {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
    }

    if (!resolved) {
      const currentUrl: string = page.url();
      if (isResolvedPublisherUrl(currentUrl)) {
        resolved = currentUrl;
      }
    }
  } catch (e) {
    log.warn(`Failed to resolve Google News URL ${url}: ${e}`);
  } finally {
    resolveWaiter?.(resolved);
    await page?.close().catch(() => {});
  }
  return resolved;
}

export async function resolveGoogleNewsUrls(
  urls: string[],
  options: ResolveGoogleNewsUrlsOptions = {},
): Promise<Map<string, string>> {
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const timeoutMs = options.timeoutMs ?? 15000;
  const batchDelayMs = Math.max(0, options.batchDelayMs ?? 400);
  const cache = options.cache;
  const result = new Map<string, string>();

  const pending: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    if (!isGoogleNewsUrl(url) || seen.has(url)) {
      continue;
    }
    seen.add(url);
    const cached = cache?.get(url);
    if (cached) {
      result.set(url, cached);
      continue;
    }
    pending.push(url);
  }

  if (pending.length === 0) {
    return result;
  }

  let browser;
  try {
    browser = await launchBrowser();
  } catch (e) {
    log.warn(
      `Unable to launch Chrome for Google News URL resolution (keeping original URLs): ${e}`,
    );
    return result;
  }

  try {
    log.info(
      `Resolving ${pending.length} Google News URL(s) via Puppeteer (concurrency=${concurrency})`,
    );
    for (let i = 0; i < pending.length; i += concurrency) {
      if (i > 0 && batchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
      }
      const batch = pending.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (url) => ({
          url,
          resolved: await resolveSingleUrl(browser, url, timeoutMs),
        })),
      );
      for (const { url, resolved } of batchResults) {
        if (resolved) {
          result.set(url, resolved);
          cache?.set(url, resolved);
        }
      }
    }
    log.info(
      `Resolved ${result.size}/${seen.size} Google News URL(s) to direct publisher URLs`,
    );
  } catch (e) {
    log.warn(
      `Google News URL batch resolution failed (keeping partial/original URLs): ${e}`,
    );
  } finally {
    await browser.close().catch(() => {});
  }

  return result;
}
