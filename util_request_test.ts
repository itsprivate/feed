import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.175.0/testing/asserts.ts";
import {
  buildProxyUrl,
  parseRetryAfterMs,
  requestWithOptions,
} from "./util.ts";

const noopSleep = async (_ms: number) => {};

Deno.test("buildProxyUrl formats explicit scheme path and preserves query", () => {
  assertEquals(
    buildProxyUrl(
      "https://news.google.com/rss/topics/ABC?hl=en-US&gl=US",
      "https://proxy.example.test/",
    ),
    "https://proxy.example.test/https/news.google.com/rss/topics/ABC?hl=en-US&gl=US",
  );
  assertEquals(
    buildProxyUrl(
      "http://example.com:8080/feed.xml",
      "https://proxy.example.test",
    ),
    "https://proxy.example.test/http/example.com:8080/feed.xml",
  );
});

Deno.test("parseRetryAfterMs parses seconds and caps to maxMs", () => {
  assertEquals(parseRetryAfterMs("3", 15000), 3000);
  assertEquals(parseRetryAfterMs("120", 15000), 15000);
  assertEquals(parseRetryAfterMs("", 15000), null);
  assertEquals(parseRetryAfterMs(null, 15000), null);
});

Deno.test("requestWithOptions skips proxy by default unless allowProxyFallback is enabled", async () => {
  const calls: string[] = [];
  const fakeFetch: typeof fetch = (input) => {
    calls.push(String(input));
    if (calls.length === 1) {
      return Promise.resolve(new Response("rate limited", { status: 429 }));
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  };

  const res = await requestWithOptions(
    "https://example.com/article",
    {},
    {
      fetchFn: fakeFetch,
      sleepFn: noopSleep,
      proxyBaseUrl: "https://proxy.example.test",
      directRetryDelaysMs: [10],
    },
  );

  assertEquals(await res.text(), "ok");
  assertEquals(calls, [
    "https://example.com/article",
    "https://example.com/article",
  ]);
});

Deno.test("requestWithOptions falls back to configured proxy on HTTP 429 and masks response.url", async () => {
  const calls: string[] = [];
  const fakeFetch: typeof fetch = (input) => {
    const url = String(input);
    calls.push(url);
    if (calls.length === 1) {
      return Promise.resolve(new Response("rate limited", { status: 429 }));
    }
    const resp = new Response("<rss>ok</rss>", { status: 200 });
    Object.defineProperty(resp, "url", { value: url, configurable: true });
    return Promise.resolve(resp);
  };

  const targetUrl = "https://news.google.com/rss/topics/WORLD?hl=en-US";
  const res = await requestWithOptions(
    targetUrl,
    {},
    {
      fetchFn: fakeFetch,
      sleepFn: noopSleep,
      proxyBaseUrl: "https://proxy.example.test",
      allowProxyFallback: true,
    },
  );

  assertEquals(res.status, 200);
  assertEquals(res.url, targetUrl);
  assertEquals(res.url.includes("proxy.example.test"), false);
  assertEquals(await res.text(), "<rss>ok</rss>");
  assertEquals(calls, [
    targetUrl,
    `https://proxy.example.test/https/news.google.com/rss/topics/WORLD?hl=en-US`,
  ]);
});

Deno.test("requestWithOptions follows redirects through proxy, masks final url, and strips credentials cross-origin", async () => {
  const calls: string[] = [];
  const capturedHeaders: Headers[] = [];
  const fakeFetch: typeof fetch = (input, init) => {
    const url = String(input);
    calls.push(url);
    capturedHeaders.push(new Headers(init?.headers));
    if (calls.length === 1) {
      return Promise.resolve(new Response("busy", { status: 503 }));
    }
    if (calls.length === 2) {
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example.org/feed.xml" },
        }),
      );
    }
    const resp = new Response("<rss>redirected</rss>", { status: 200 });
    Object.defineProperty(resp, "url", { value: url, configurable: true });
    return Promise.resolve(resp);
  };

  const res = await requestWithOptions(
    "https://news.google.com/articles/ABC",
    { headers: { Authorization: "Bearer secret-token" } },
    {
      fetchFn: fakeFetch,
      sleepFn: noopSleep,
      proxyBaseUrl: "https://proxy.example.test",
      allowProxyFallback: true,
      googleCookie: "NID=secret",
    },
  );

  assertEquals(await res.text(), "<rss>redirected</rss>");
  assertEquals(res.url, "https://other.example.org/feed.xml");
  assertEquals(calls, [
    "https://news.google.com/articles/ABC",
    "https://proxy.example.test/https/news.google.com/articles/ABC",
    "https://proxy.example.test/https/other.example.org/feed.xml",
  ]);
  // Same-origin proxy call kept credentials; cross-origin redirect stripped them.
  assertEquals(capturedHeaders[1].get("authorization"), "Bearer secret-token");
  assertEquals(capturedHeaders[1].get("cookie"), "NID=secret");
  assertEquals(capturedHeaders[2].get("authorization"), null);
  assertEquals(capturedHeaders[2].get("cookie"), null);
});

Deno.test("requestWithOptions blocks SSRF and self-loop redirects in proxy flow", async () => {
  const secretProxy = "https://proxy.example.test";
  for (
    const maliciousLocation of [
      "http://127.0.0.1:8080/admin",
      `${secretProxy}/https/internal.test/`,
    ]
  ) {
    let calls = 0;
    const fakeFetch: typeof fetch = () => {
      calls++;
      if (calls === 1) {
        return Promise.resolve(new Response("429", { status: 429 }));
      }
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: maliciousLocation },
        }),
      );
    };

    const err = await assertRejects(
      () =>
        requestWithOptions(
          "https://news.google.com/rss/topics/WORLD",
          {},
          {
            fetchFn: fakeFetch,
            sleepFn: noopSleep,
            proxyBaseUrl: secretProxy,
            allowProxyFallback: true,
          },
        ),
      Error,
      "blocked redirect",
    );
    assertEquals(err.message.includes("proxy.example.test"), false);
    assertEquals(calls, 2);
  }
});

Deno.test("requestWithOptions rejects proxy redirect loops exceeding MAX_PROXY_REDIRECTS", async () => {
  let calls = 0;
  const fakeFetch: typeof fetch = () => {
    calls++;
    if (calls === 1) {
      return Promise.resolve(new Response("429", { status: 429 }));
    }
    return Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: `https://news.google.com/rss/hop-${calls}` },
      }),
    );
  };

  await assertRejects(
    () =>
      requestWithOptions(
        "https://news.google.com/rss/topics/WORLD",
        {},
        {
          fetchFn: fakeFetch,
          sleepFn: noopSleep,
          proxyBaseUrl: "https://proxy.example.test",
          allowProxyFallback: true,
        },
      ),
    Error,
    "too many redirects",
  );
});

Deno.test("requestWithOptions retries directly with Retry-After when no proxy is configured", async () => {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const fakeFetch: typeof fetch = (input) => {
    calls.push(String(input));
    if (calls.length === 1) {
      return Promise.resolve(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "4" },
        }),
      );
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  };

  const res = await requestWithOptions(
    "https://news.google.com/rss/topics/WORLD",
    {},
    {
      fetchFn: fakeFetch,
      sleepFn: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      proxyBaseUrl: "",
      allowProxyFallback: true,
      directRetryDelaysMs: [100, 200],
    },
  );

  assertEquals(await res.text(), "ok");
  assertEquals(calls.length, 2);
  assertEquals(sleeps, [4000]);
});

Deno.test("requestWithOptions never leaks proxy host in errors when proxy fails", async () => {
  const secretProxy = "https://hidden-relay-99.example.test";
  const fakeFetch: typeof fetch = (input) => {
    const url = String(input);
    if (url.startsWith(secretProxy)) {
      return Promise.reject(new TypeError(`connection refused to ${url}`));
    }
    return Promise.resolve(new Response("too many", { status: 429 }));
  };

  const err = await assertRejects(
    () =>
      requestWithOptions(
        "https://news.google.com/rss/topics/WORLD",
        {},
        {
          fetchFn: fakeFetch,
          sleepFn: noopSleep,
          proxyBaseUrl: secretProxy,
          allowProxyFallback: true,
          directRetryDelaysMs: [10],
        },
      ),
    Error,
  );

  assertStringIncludes(err.message, "https://news.google.com/rss/topics/WORLD");
  assertEquals(err.message.includes("hidden-relay-99.example.test"), false);
});

Deno.test("requestWithOptions omits GOOGLE_COOKIE on news.google.com /rss and /rss/* endpoints", async () => {
  const seenCookies = new Map<string, string | null>();
  const fakeFetch: typeof fetch = (input, init) => {
    const url = String(input);
    seenCookies.set(url, new Headers(init?.headers).get("cookie"));
    return Promise.resolve(new Response("ok", { status: 200 }));
  };

  for (
    const url of [
      "https://news.google.com/rss?hl=en-US",
      "https://news.google.com/rss/topics/WORLD",
      "https://news.google.com/articles/ABC",
    ]
  ) {
    const r = await requestWithOptions(
      url,
      {},
      { fetchFn: fakeFetch, googleCookie: "NID=secret", proxyBaseUrl: "" },
    );
    await r.body?.cancel();
  }

  assertEquals(seenCookies.get("https://news.google.com/rss?hl=en-US"), null);
  assertEquals(
    seenCookies.get("https://news.google.com/rss/topics/WORLD"),
    null,
  );
  assertEquals(
    seenCookies.get("https://news.google.com/articles/ABC"),
    "NID=secret",
  );
});

Deno.test("requestWithOptions does not retry or proxy non-idempotent POST requests", async () => {
  let callCount = 0;
  const fakeFetch: typeof fetch = () => {
    callCount++;
    return Promise.resolve(new Response("rate limited", { status: 429 }));
  };

  await assertRejects(
    () =>
      requestWithOptions(
        "https://api.example.com/submit",
        { method: "POST", body: "{}" },
        {
          fetchFn: fakeFetch,
          sleepFn: noopSleep,
          proxyBaseUrl: "https://proxy.example.test",
          allowProxyFallback: true,
        },
      ),
    Error,
    "429",
  );
  assertEquals(callCount, 1);
});

Deno.test("requestWithOptions uses proxy first when preferProxy is true and falls back to direct when proxy fails", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.startsWith("https://proxy.example.test/")) {
      return Promise.resolve(
        new Response("<html>proxied</html>", { status: 200 }),
      );
    }
    return Promise.resolve(
      new Response("<html>direct</html>", { status: 200 }),
    );
  };

  const res = await requestWithOptions(
    "https://news.google.com/topics/CHINA?hl=en-US",
    {},
    {
      fetchFn: fakeFetch,
      sleepFn: noopSleep,
      proxyBaseUrl: "https://proxy.example.test",
      allowProxyFallback: true,
      preferProxy: true,
      googleCookie: "",
    },
  );
  assertEquals(await res.text(), "<html>proxied</html>");
  assertEquals(res.url, "https://news.google.com/topics/CHINA?hl=en-US");
  assertEquals(seenUrls, [
    "https://proxy.example.test/https/news.google.com/topics/CHINA?hl=en-US",
  ]);

  // When proxy transport errors, falls back to direct fetch without retrying proxy again
  const fallbackUrls: string[] = [];
  const flakyProxyFetch: typeof fetch = (input) => {
    const url = String(input);
    fallbackUrls.push(url);
    if (url.startsWith("https://proxy.example.test/")) {
      return Promise.reject(new TypeError("proxy unreachable"));
    }
    return Promise.resolve(
      new Response("<html>direct-ok</html>", { status: 200 }),
    );
  };

  const res2 = await requestWithOptions(
    "https://news.google.com/topics/CHINA?hl=en-US",
    {},
    {
      fetchFn: flakyProxyFetch,
      sleepFn: noopSleep,
      proxyBaseUrl: "https://proxy.example.test",
      allowProxyFallback: true,
      preferProxy: true,
      googleCookie: "",
    },
  );
  assertEquals(await res2.text(), "<html>direct-ok</html>");
  assertEquals(fallbackUrls, [
    "https://proxy.example.test/https/news.google.com/topics/CHINA?hl=en-US",
    "https://news.google.com/topics/CHINA?hl=en-US",
  ]);
});
