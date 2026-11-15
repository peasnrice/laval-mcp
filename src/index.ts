import { WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import { DATASET_IDS, OPENDATA_CRON, type DatasetId } from "./config";
import { runCrawl, runScheduled } from "./crawler";
import { describeEmbedding } from "./extract";
import type { Env } from "./env";
import { ICON_SVG, landingPage } from "./landing";
import { buildServer } from "./mcp";
import { runOpenData, type OdFetch } from "./opendata";
import { Store } from "./store";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
};

const withCors = (res: Response) => {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

async function handleMcp(request: Request, env: Env, origin: string): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response("Method not allowed (stateless server: POST only).", { status: 405, headers: { Allow: "POST" } });
  }
  if (env.MCP_RATE_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.MCP_RATE_LIMITER.limit({ key: ip });
    if (!success) return new Response("Too many requests — slow down (60/minute).", { status: 429, headers: { "Retry-After": "60" } });
  }
  if (await isLegacyRequest(request)) {
    // 2025-era clients: fresh server + stateless transport, plain JSON responses.
    const server = buildServer(env, origin);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      // Body is fully materialised in JSON mode; safe to close after the response is built.
      queueMicrotask(() => void server.close().catch(() => {}));
    }
  }
  const modern = createMcpHandler(() => buildServer(env, origin), { legacy: "reject", responseMode: "json" });
  return modern.fetch(request);
}

/** The open-data importer's only HTTP client; it restricts every URL to www.donneesquebec.ca. */
// Wrapped: Workers throws "Illegal invocation" when fetch is called as a method of another object.
const openDataFetch: OdFetch = (url, init) => fetch(url, init);

function authorized(request: Request, env: Env) {
  const h = request.headers.get("Authorization") ?? "";
  return !!env.ADMIN_TOKEN && h === `Bearer ${env.ADMIN_TOKEN}`;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === "/mcp") return withCors(await handleMcp(request, env, origin));

    const store = new Store(env.DB);
    if (url.pathname === "/" && request.method === "GET") {
      const q = url.searchParams.get("lang");
      const lang = q === "en" || q === "fr" ? q : /^en\b/i.test(request.headers.get("Accept-Language") ?? "") ? "en" : "fr";
      const counts = await store.counts();
      const last = await store.getJson<{ at: string; report: { blocked?: string } }>("last_run");
      const html = landingPage(lang, origin, { lastRun: last?.at ?? null, indexed: counts.indexed ?? 0, pending: counts.pending ?? 0, blocked: last?.report?.blocked ?? null });
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", Vary: "Accept-Language" } });
    }
    if (url.pathname === "/icon.svg" || url.pathname === "/favicon.ico") {
      return new Response(ICON_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    }
    if (url.pathname === "/health") {
      return json({ ok: true, counts: await store.counts(), last_run: await store.getJson("last_run"), backoff_until: await store.getMeta("backoff_until") });
    }
    if (url.pathname === "/changes") {
      // Public changelog: what the daily crawl added, updated or removed.
      const since = url.searchParams.get("since") ?? new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
      const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200);
      return withCors(json({ since, changes: await store.recentChanges({ since, limit }) }));
    }

    if (url.pathname.startsWith("/admin/")) {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      if (url.pathname === "/admin/crawl") {
        const p = url.searchParams;
        const report = await runCrawl(env, {
          trigger: "admin",
          maxRequests: p.get("requests") ? Number(p.get("requests")) : undefined,
          maxIndex: p.get("max") ? Number(p.get("max")) : undefined,
          sweep: p.get("sweep") === "1",
          indexOnly: p.get("index_only") === "1",
        });
        return json(report);
      }
      if (url.pathname === "/admin/opendata") {
        // Manual open-data import (Données Québec only): ?dataset=addresses,permits&force=1
        const names = (url.searchParams.get("dataset") ?? "").split(",").map((d) => d.trim()).filter(Boolean);
        const unknown = names.filter((d) => !DATASET_IDS.includes(d as DatasetId));
        if (unknown.length) return json({ error: `unknown dataset: ${unknown.join(", ")}`, datasets: DATASET_IDS }, 400);
        return json(await runOpenData(env, { fetch: openDataFetch, datasets: names as DatasetId[], force: url.searchParams.get("force") === "1" }));
      }
      if (url.pathname === "/admin/unblock") {
        await store.deleteMeta("backoff_until");
        await store.releaseLock("crawl");
        return json({ ok: true });
      }
      if (url.pathname === "/admin/requeue") {
        // e.g. a long PDF indexed truncated before documents were split into sections.
        const target = url.searchParams.get("id") ?? url.searchParams.get("url");
        if (!target) return json({ error: "id or url required" }, 400);
        const doc = await store.requeue(target);
        if (!doc) return json({ error: "not found" }, 404);
        if (doc.requeued_as === "parent" && doc.parent) {
          return json({
            ok: true,
            id: doc.parent.id,
            url: doc.parent.url,
            previous_status: doc.status, // the section's
            parent_previous_status: doc.parent.status,
            note: "a section with no text left: its parent document was requeued instead (its re-split re-queues the section)",
            section_id: doc.section_id,
          });
        }
        return json({
          ok: true,
          id: doc.id,
          url: doc.url,
          previous_status: doc.status,
          ...(doc.requeued_as === "section_text" ? { note: "a section: re-indexed from its staged or stored text (to re-fetch it, requeue its parent)", parent_id: doc.parent_id } : {}),
        });
      }
      if (url.pathname === "/admin/runs") return json(await store.lastRuns(20));
      if (url.pathname === "/admin/check-embeddings") return json(await describeEmbedding(env.AI));
      return json({ error: "unknown admin endpoint" }, 404);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === OPENDATA_CRON) {
      // Open data only: no laval.ca crawl, no Bright Data, its own lock.
      ctx.waitUntil(runOpenData(env, { fetch: openDataFetch }).then((r) => console.log("opendata", event.cron, JSON.stringify(r))));
      return;
    }
    ctx.waitUntil(runScheduled(env, event.cron).then((r) => console.log("crawl", event.cron, JSON.stringify(r))));
  },
} satisfies ExportedHandler<Env>;
