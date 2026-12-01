import { assertEquals } from "https://deno.land/std@0.175.0/testing/asserts.ts";
import {
  buildActiveSitesManifest,
  sanitizeErrorForReport,
  sanitizeUrlForReport,
} from "./health.ts";
import type { Config } from "./interface.ts";

Deno.test("sanitizeUrlForReport strips query parameters and credentials", () => {
  assertEquals(
    sanitizeUrlForReport("https://news.google.com/rss/search?q=yahoo&token=secret123"),
    "https://news.google.com/rss/search",
  );
  assertEquals(
    sanitizeUrlForReport("https://api.example.com/v1/feed"),
    "https://api.example.com/v1/feed",
  );
});

Deno.test("sanitizeErrorForReport redacts bearer tokens and URL query params", () => {
  const err = new Error(
    "Fetch https://example.com/api?key=abc failed with Authorization Bearer sk-secret-token-123",
  );
  assertEquals(
    sanitizeErrorForReport(err),
    "Fetch https://example.com/api failed with Authorization Bearer ***",
  );
});

Deno.test("buildActiveSitesManifest includes www and active visible sites with canonical domains", () => {
  const mockConfig = {
    sites: {
      www: { standalone: true, port: 9001 },
      china: { tags: ["source-google-china"] },
      bloombergnew: {
        domain: "bbg.buzzing.cc",
        no_publish: true,
        tags: ["source-sitemap-bloomberg"],
      },
      economist: { tags: ["source-bluesky-economist"] },
      stopped_site: { stop: true, tags: ["source-stopped"] },
      hidden_site: { hide: true, tags: ["source-hidden"] },
      empty_site: { tags: ["tech"] },
      devfeed: { dev: true, tags: ["source-dev"] },
    },
  } as unknown as Config;

  const manifest = buildActiveSitesManifest(mockConfig);
  assertEquals(manifest, [
    {
      id: "www",
      feedUrl: "https://www.buzzing.cc/feed.json",
      tier: "index",
      externallyPublished: false,
      sources: [],
    },
    {
      id: "china",
      feedUrl: "https://china.buzzing.cc/feed.json",
      tier: "default",
      externallyPublished: false,
      sources: ["source-google-china"],
    },
    {
      id: "bloombergnew",
      feedUrl: "https://bbg.buzzing.cc/feed.json",
      tier: "default",
      externallyPublished: true,
      sources: ["source-sitemap-bloomberg"],
    },
    {
      id: "economist",
      feedUrl: "https://economist.buzzing.cc/feed.json",
      tier: "slow",
      externallyPublished: false,
      sources: ["source-bluesky-economist"],
    },
  ]);
});
