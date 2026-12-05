import { assertEquals, assertRejects } from "../deps.ts";
import {
  fetchGoogleNewsWeb,
  parseGoogleNewsWebHtml,
  type ScrapeAttemptResult,
} from "./fetch-googlenews-web.ts";

const noopSleep = async (_ms: number) => {};

Deno.test("parseGoogleNewsWebHtml extracts topic articles from ./read/ links and tolerates missing/invalid datetime", () => {
  const html = `
    <html>
      <head><title>Google News - China</title></head>
      <body>
        <div>
          <a href="./read/CBMiValid123?hl=en-US">China exports rise in November</a>
          <div data-n-tid="source">Reuters</div>
          <time datetime="2026-12-05T04:00:00Z">1 hour ago</time>
          <img src="/api/attachments/thumb1.jpg" />
        </div>
        <div>
          <a href="./read/CBMiNoTime456?hl=en-US">Article without valid time</a>
          <div data-n-tid="source">Bloomberg</div>
          <time datetime="not-a-date">recently</time>
        </div>
        <div>
          <a href="./read/CBMiEmptyTitle">   </a>
        </div>
      </body>
    </html>
  `;

  const articles = parseGoogleNewsWebHtml(html);
  assertEquals(articles.length, 2);
  assertEquals(articles[0], {
    title: "China exports rise in November",
    link: "https://news.google.com/read/CBMiValid123?hl=en-US",
    image: "https://news.google.com/api/attachments/thumb1.jpg",
    source: "Reuters",
    datetime: "2026-12-05T04:00:00.000Z",
    time: "1 hour ago",
    articleType: "topic",
  });
  assertEquals(articles[1].title, "Article without valid time");
  assertEquals(articles[1].datetime, "");
});

Deno.test("parseGoogleNewsWebHtml falls back to ./articles/ and legacy <article> markup", () => {
  const articlesHtml = `
    <div>
      <a href="./articles/CBMiAlt789?hl=en-US">Alternate link format</a>
      <div data-n-tid="s">AP News</div>
      <time datetime="2026-12-05T03:00:00Z">2h</time>
    </div>
  `;
  const alt = parseGoogleNewsWebHtml(articlesHtml);
  assertEquals(alt.length, 1);
  assertEquals(
    alt[0].link,
    "https://news.google.com/articles/CBMiAlt789?hl=en-US",
  );
  assertEquals(alt[0].source, "AP News");

  const legacyHtml = `
    <article>
      <a href="./article/CBMiLegacy"></a>
      <h4>Legacy headline</h4>
      <div data-n-tid="src">BBC</div>
      <div><time datetime="2026-12-05T02:00:00Z">3h</time></div>
    </article>
  `;
  const legacy = parseGoogleNewsWebHtml(legacyHtml);
  assertEquals(legacy.length, 1);
  assertEquals(legacy[0].title, "Legacy headline");
  assertEquals(legacy[0].link, "https://news.google.com/article/CBMiLegacy");
  assertEquals(legacy[0].articleType, "regular");
});

Deno.test("fetchGoogleNewsWeb retries on 0 articles (HTTP 200) and succeeds without HTTP fallback", async () => {
  const sleepCalls: number[] = [];
  let scrapeCalls = 0;
  let fallbackCalls = 0;

  const articles = await fetchGoogleNewsWeb(
    "https://news.google.com/topics/CHINA",
    {
      retryDelayMs: 50,
      sleepFn: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
      scrapeOnceFn: (_url, attempt): Promise<ScrapeAttemptResult> => {
        scrapeCalls++;
        if (attempt === 1) {
          return Promise.resolve({
            articles: [],
            status: 200,
            finalUrl: "https://news.google.com/topics/CHINA",
            title: "Google News",
            htmlLength: 1000,
          });
        }
        return Promise.resolve({
          articles: [
            {
              title: "Recovered on retry",
              link: "https://news.google.com/read/CBMi1",
              image: "",
              source: "Reuters",
              datetime: "2026-12-05T04:00:00.000Z",
              time: "1h",
              articleType: "topic",
            },
          ],
          status: 200,
          finalUrl: "https://news.google.com/topics/CHINA",
          title: "Google News - China",
          htmlLength: 50000,
        });
      },
      httpFallbackFn: () => {
        fallbackCalls++;
        return Promise.resolve({
          articles: [],
          status: 200,
          finalUrl: "https://news.google.com/topics/CHINA",
          title: "",
          htmlLength: 0,
        });
      },
    },
  );

  assertEquals(articles.length, 1);
  assertEquals(articles[0].title, "Recovered on retry");
  assertEquals(scrapeCalls, 2);
  assertEquals(fallbackCalls, 0);
  assertEquals(sleepCalls, [50]);
});

Deno.test("fetchGoogleNewsWeb switches immediately to HTTP fallback on HTTP 429 or /sorry block", async () => {
  let scrapeCalls = 0;
  let fallbackCalls = 0;

  const articles = await fetchGoogleNewsWeb(
    "https://news.google.com/topics/CHINA",
    {
      sleepFn: noopSleep,
      scrapeOnceFn: (): Promise<ScrapeAttemptResult> => {
        scrapeCalls++;
        return Promise.resolve({
          articles: [],
          status: 429,
          finalUrl: "https://www.google.com/sorry/index",
          title: "Sorry...",
          htmlLength: 500,
        });
      },
      httpFallbackFn: (): Promise<ScrapeAttemptResult> => {
        fallbackCalls++;
        return Promise.resolve({
          articles: [
            {
              title: "Recovered via proxy HTTP",
              link: "https://news.google.com/read/CBMiProxy",
              image: "",
              source: "FT",
              datetime: "2026-12-05T04:00:00.000Z",
              time: "1h",
              articleType: "topic",
            },
          ],
          status: 200,
          finalUrl: "https://news.google.com/topics/CHINA",
          title: "Google News - China",
          htmlLength: 40000,
        });
      },
    },
  );

  assertEquals(articles.length, 1);
  assertEquals(articles[0].title, "Recovered via proxy HTTP");
  assertEquals(scrapeCalls, 1);
  assertEquals(fallbackCalls, 1);
});

Deno.test("fetchGoogleNewsWeb uses HTTP fallback after repeated empty Puppeteer scrapes", async () => {
  let scrapeCalls = 0;
  let fallbackCalls = 0;

  const articles = await fetchGoogleNewsWeb(
    "https://news.google.com/topics/CHINA",
    {
      sleepFn: noopSleep,
      scrapeOnceFn: (): Promise<ScrapeAttemptResult> => {
        scrapeCalls++;
        return Promise.resolve({
          articles: [],
          status: 200,
          finalUrl: "https://news.google.com/topics/CHINA",
          title: "Google News",
          htmlLength: 1000,
        });
      },
      httpFallbackFn: (): Promise<ScrapeAttemptResult> => {
        fallbackCalls++;
        return Promise.resolve({
          articles: [
            {
              title: "Fallback article",
              link: "https://news.google.com/read/CBMiFallback",
              image: "",
              source: "WSJ",
              datetime: "2026-12-05T04:00:00.000Z",
              time: "1h",
              articleType: "topic",
            },
          ],
          status: 200,
          finalUrl: "https://news.google.com/topics/CHINA",
          title: "Google News - China",
          htmlLength: 35000,
        });
      },
    },
  );

  assertEquals(articles.length, 1);
  assertEquals(scrapeCalls, 2);
  assertEquals(fallbackCalls, 1);
});

Deno.test("fetchGoogleNewsWeb rethrows error when all Puppeteer attempts and HTTP fallback throw", async () => {
  await assertRejects(
    () =>
      fetchGoogleNewsWeb("https://news.google.com/topics/CHINA", {
        sleepFn: noopSleep,
        scrapeOnceFn: () => Promise.reject(new Error("navigation timeout")),
        httpFallbackFn: () => Promise.reject(new Error("proxy failed")),
      }),
    Error,
    "navigation timeout",
  );
});
