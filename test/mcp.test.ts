import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { FakeSite, fixtureText, makeEnv } from "./helpers";

const ORIGIN = "https://laval-mcp.example.workers.dev";
let env: any;

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: unknown) => { throw new Error(`direct fetch attempted: ${String(input)}`); });
  env = makeEnv().env;
  const site = new FakeSite();
  for (let i = 0; i < 5; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    if (!r.pending_left) break;
  }
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

const call = (req: Request) => worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} } as any);
const workerFetch = (input: any, init?: any) => call(new Request(input, init));

async function connect(era: "legacy" | "modern") {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: workerFetch as any }));
  return client;
}

const textOf = (r: any) => r.content.map((c: any) => c.text).join("\n");

for (const era of ["legacy", "modern"] as const) {
  describe(`MCP over HTTP (${era} era)`, () => {
    it("lists the three laval_ tools with read-only annotations", async () => {
      const c = await connect(era);
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["laval_get_document", "laval_list_updates", "laval_search_documents"]);
      for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
      await c.close();
    });

    it("searches and cites official URLs", async () => {
      const c = await connect(era);
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "politique de déneigement" } });
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain("https://www.laval.ca/organisation-municipale/salle-presse/communiques-presse/politique-deneigement-2026/");
      const j: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json", kinds: ["news_release"] } });
      expect(j.structuredContent.results.every((x: any) => x.kind === "news_release")).toBe(true);
      expect(j.structuredContent.sources.length).toBeGreaterThan(0);
      await c.close();
    });

    it("lists updates and reads a document in parts", async () => {
      const c = await connect(era);
      const u: any = await c.callTool({ name: "laval_list_updates", arguments: { since: "2026-10-01", response_format: "json", limit: 50 } });
      const results = u.structuredContent.results;
      expect(results.length).toBeGreaterThan(3);
      const dates = results.map((x: any) => x.date);
      expect([...dates].sort().reverse()).toEqual(dates);
      const d: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: results[0].id, max_chars: 1000 } });
      expect(d.isError).toBeFalsy();
      expect(textOf(d)).toContain(results[0].url);
      await c.close();
    });

    it("rejects unknown arguments and explains unknown documents", async () => {
      const c = await connect(era);
      const bad: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "parc", kind: "page" } }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
      expect(bad.isError).toBe(true);
      const missing: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "doesnotexist" } });
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toContain("laval_search_documents");
      await c.close();
    });
  });
}

describe("HTTP routes", () => {
  it("serves the landing page in both languages", async () => {
    const fr = await call(new Request(`${ORIGIN}/`));
    expect(await fr.text()).toContain("non officiel");
    const en = await call(new Request(`${ORIGIN}/?lang=en`));
    expect(await en.text()).toContain("unofficial");
  });
  it("exposes the changelog", async () => {
    const r = await call(new Request(`${ORIGIN}/changes?since=2000-01-01`));
    const j: any = await r.json();
    expect(j.changes.length).toBeGreaterThan(0);
    expect(j.changes[0]).toHaveProperty("change");
  });
  it("protects admin endpoints", async () => {
    expect((await call(new Request(`${ORIGIN}/admin/crawl`, { method: "POST" }))).status).toBe(401);
  });
  it("answers GET /mcp with 405", async () => {
    expect((await call(new Request(`${ORIGIN}/mcp`))).status).toBe(405);
  });
});
