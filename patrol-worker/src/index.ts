import { runPatrol } from "./patrol";
import type { Env } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const secret = (env.PATROL_TRIGGER_SECRET ?? "").trim();
  if (!secret) return false; // fail closed
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return false;
  return timingSafeEqual(token, secret);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, service: "buzzing-patrol" });
    }

    if (url.pathname === "/patrol/status" || url.pathname === "/patrol/run") {
      if (!(await isAuthorized(request, env))) {
        return json({ error: "unauthorized" }, 401);
      }
      if (url.pathname === "/patrol/status") {
        if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
        const result = await runPatrol(env, { dryRun: true });
        return json(result);
      }
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
      const result = await runPatrol(env, {
        force: url.searchParams.get("force") === "1",
        dryRun: url.searchParams.get("dry") === "1",
      });
      return json(result);
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runPatrol(env)
        .then((r) =>
          console.log(
            `[patrol] healthy=${r.snapshot.healthy} sent=${r.sent} reason=${r.reason} keys=${r.snapshot.anomalyKeys.join(",")}`,
          ),
        )
        .catch((e) => console.error("[patrol] run failed", e)),
    );
  },
} satisfies ExportedHandler<Env>;
