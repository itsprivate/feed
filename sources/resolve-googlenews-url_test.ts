import { assertEquals } from "../deps.ts";
import {
  isGoogleIntermediateHost,
  isGoogleNewsUrl,
  isResolvedPublisherUrl,
  resolveGoogleNewsUrls,
} from "./resolve-googlenews-url.ts";

Deno.test("isGoogleIntermediateHost recognizes Google redirect domains", () => {
  assertEquals(isGoogleIntermediateHost("news.google.com"), true);
  assertEquals(isGoogleIntermediateHost("consent.google.com"), true);
  assertEquals(isGoogleIntermediateHost("google.com"), true);
  assertEquals(isGoogleIntermediateHost("www.gstatic.com"), true);
  assertEquals(isGoogleIntermediateHost("www.reuters.com"), false);
  assertEquals(isGoogleIntermediateHost("finance.yahoo.com"), false);
  assertEquals(isGoogleIntermediateHost("notgoogle.com"), false);
});

Deno.test("isGoogleNewsUrl matches RSS article and web read URLs only", () => {
  assertEquals(
    isGoogleNewsUrl("https://news.google.com/rss/articles/CBMi123?oc=5"),
    true,
  );
  assertEquals(
    isGoogleNewsUrl("https://news.google.com/articles/CBMi123"),
    true,
  );
  assertEquals(
    isGoogleNewsUrl("https://news.google.com/read/CBMi123?hl=en-US"),
    true,
  );
  assertEquals(
    isGoogleNewsUrl("https://news.google.com/topics/CAAq123"),
    false,
  );
  assertEquals(
    isGoogleNewsUrl("https://finance.yahoo.com/markets/article/foo.html"),
    false,
  );
});

Deno.test("isResolvedPublisherUrl accepts direct http(s) publisher URLs", () => {
  assertEquals(
    isResolvedPublisherUrl("https://www.reuters.com/world/foo-2026-12-01/"),
    true,
  );
  assertEquals(
    isResolvedPublisherUrl(
      "https://finance.yahoo.com/markets/article/foo.html",
    ),
    true,
  );
  assertEquals(
    isResolvedPublisherUrl("https://news.google.com/rss/articles/CBMi123"),
    false,
  );
  assertEquals(isResolvedPublisherUrl("about:blank"), false);
  assertEquals(isResolvedPublisherUrl("chrome-error://chromewebdata/"), false);
});

Deno.test("resolveGoogleNewsUrls uses cache without launching browser", async () => {
  const gnUrl = "https://news.google.com/rss/articles/CBMiCachedExample?oc=5";
  const directUrl = "https://www.reuters.com/world/cached-story/";
  const cache = new Map<string, string>([[gnUrl, directUrl]]);

  const resolved = await resolveGoogleNewsUrls(
    [gnUrl, "https://finance.yahoo.com/already-direct"],
    { cache },
  );
  assertEquals(resolved.size, 1);
  assertEquals(resolved.get(gnUrl), directUrl);
});
