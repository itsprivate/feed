import googlenews, { getGoogleNewsRedirectUrlByBody } from "./googlenews.ts";
import googlenewsweb from "./googlenewsweb.ts";
import { assertEquals } from "../deps.ts";
import { RSSItem } from "./rss.ts";

Deno.test("googlenews adapter parses legacy redirect body", () => {
  const body =
    `<body class="y0K44d quxSkb"></body><c-wiz jsrenderer="lW1Lhc" class="jtabgf" data-n-au="https://apnews.com/article/russia-ukraine-kyiv-politics-government-european-union-30925e2a28638d1fb971b64d10acd6f8" data-n-zris="1" data-n-ziab="1" jsshadow jsdata="deferred-i1" data-p="%.@.[[&quot;en-US&quot;,&quot;US&quot;,[&quot;SPORTS_FULL_COVERAGE&quot;,&quot;WEB_TEST_1_0_0&quot;],null,[],1,1,&quot;US:en&quot;,null,null,null,null,null,null,null,false,5],&quot;en-US&quot;,&quot;US&quot;,true,[2,4,28],1,true,&quot;506422671&quot;,false,false,null,false],&quot;CBMicmh0dHBzOi8vYXBuZXdzLmNvbS9hcnRpY2xlL3J1c3NpYS11a3JhaW5lLWt5aXYtcG9saXRpYS1nb3Zlcm5tZW50LWV1cm9wZWFuLXVuaW9uLTMwOTI1ZTJhMjg2MzhkMWZiOTcxYjY0ZDEwYWNkNmY40gEA&quot;,1,1]" jscontroller="he6YWd" jsaction="rcuQ6b:npT2md" data-node-index="0;0" jsmodel="hc6Ubd" view c-wiz>Opening <a href="https://apnews.com/article/russia-ukraine-kyiv-politics-government-european-union-30925e2a28638d1fb971b64d10acd6f8" jsname="tljFtd" rel="nofollow">https://apnews.com/article/russia-ukraine-kyiv-politics-government-european-union-30925e2a28638d1fb971b64d10acd6f8</a><c-data id="i1" jsdata=" SVrtBe;_;1"></c-data></c-wiz>`;

  const url = getGoogleNewsRedirectUrlByBody(body);
  assertEquals(
    url,
    "https://apnews.com/article/russia-ukraine-kyiv-politics-government-european-union-30925e2a28638d1fb971b64d10acd6f8",
  );
});

Deno.test("googlenews uses source.url for getHostname and preserves _raw_url after resolve", async () => {
  const gnUrl = "https://news.google.com/rss/articles/CBMiExample?oc=5";
  const directUrl =
    "https://finance.yahoo.com/markets/article/ai-limits-123.html";
  const raw = {
    id: "CBMiExample",
    title: { value: "AI limits - Yahoo Finance" },
    published: "2026-12-01T00:00:00.000Z",
    links: [{ href: gnUrl }],
    source: { url: "https://finance.yahoo.com", value: "Yahoo Finance" },
  } as unknown as RSSItem;

  const item = new googlenews(raw);
  await item.init();

  // Before resolution: hostname comes from <source url="...">
  assertEquals(item.getHostname(), "finance.yahoo.com");
  assertEquals(item.getUrl(), gnUrl);

  // After resolution: url becomes direct, _raw_url preserves Google News URL
  await item.setResolvedUrl(directUrl);
  assertEquals(item.getUrl(), directUrl);
  assertEquals(item.getRawUrl(), gnUrl);
  assertEquals(item.getHostname(), "finance.yahoo.com");

  const formated = item.getFormatedItemSync();
  assertEquals(formated.url, directUrl);
  assertEquals(formated._raw_url, gnUrl);

  const cachedKeys = item.getCachedKeys();
  assertEquals(cachedKeys.includes(directUrl), true);
  assertEquals(cachedKeys.includes(gnUrl), true);
});

Deno.test("googlenewsweb preserves _raw_url and updates url on setResolvedUrl", async () => {
  const gnUrl = "https://news.google.com/read/CBMiWebExample?hl=en-US";
  const directUrl = "https://www.reuters.com/world/china/example-2026-12-01/";
  const item = new googlenewsweb({
    title: "Example China News",
    link: gnUrl,
    image: "",
    source: "Reuters",
    datetime: "2026-12-01T01:00:00.000Z",
    time: "1 hour ago",
    articleType: "topic",
  });
  await item.init();
  assertEquals(item.getUrl(), gnUrl);

  await item.setResolvedUrl(directUrl);
  assertEquals(item.getUrl(), directUrl);
  assertEquals(item.getRawUrl(), gnUrl);
  assertEquals(item.getRawItem()._url, directUrl);
  assertEquals(item.getFormatedItemSync()._raw_url, gnUrl);
});
