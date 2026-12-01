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

Deno.test("sanitizeErrorForReport redacts configured FETCH_PROXY_URL host, port, path, and case variants", () => {
  const prev = Deno.env.get("FETCH_PROXY_URL");
  Deno.env.set(
    "FETCH_PROXY_URL",
    "https://secret-proxy.example.test:8443/private-relay/",
  );
  try {
    const err = new Error(
      "connect failed to https://SECRET-PROXY.example.test:8443/private-relay/https/news.google.com/rss?a=1 (TLS host secret-proxy.example.test)",
    );
    const sanitized = sanitizeErrorForReport(err);
    assertEquals(sanitized.toLowerCase().includes("secret-proxy.example.test"), false);
    assertEquals(sanitized.toLowerCase().includes("private-relay"), false);
    assertEquals(sanitized.includes("[redacted-proxy]"), true);
  } finally {
    if (prev === undefined) {
      Deno.env.delete("FETCH_PROXY_URL");
    } else {
      Deno.env.set("FETCH_PROXY_URL", prev);
    }
  }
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
