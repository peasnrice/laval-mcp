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
    it("lists the laval_ tools with read-only annotations", async () => {
      const c = await connect(era);
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["laval_get_councillor", "laval_get_document", "laval_get_roadwork", "laval_get_zoning", "laval_list_permits_near", "laval_list_updates", "laval_neighbourhood_guide", "laval_resolve_address", "laval_search_documents"]);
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
      expect(j.structuredContent.results.length).toBeGreaterThan(0);
      for (const x of j.structuredContent.results) expect(x.url).toMatch(/^https:\/\/www\.laval\.ca\//);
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
      expect(missing.isError).toBeFalsy();
      expect(missing.structuredContent).toMatchObject({ status: "not_found", document: null });
      expect(textOf(missing)).toContain("laval_search_documents");
      await c.close();
    });

    it("links tool results to document resources", async () => {
      const c = await connect(era);
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
      const links = r.content.filter((x: any) => x.type === "resource_link");
      expect(links.length).toBeGreaterThan(0);
      expect(links[0].uri).toMatch(/^laval:\/\/document\/[0-9a-f]{16}$/);
      expect(links[0].mimeType).toBe("text/markdown");
      const u: any = await c.callTool({ name: "laval_list_updates", arguments: { since: "2026-10-01" } });
      expect(u.content.some((x: any) => x.type === "resource_link")).toBe(true);
      await c.close();
    });

    it("lists fixed resources and the document template", async () => {
      const c = await connect(era);
      const { resources } = await c.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual(["laval://about", "laval://updates/recent"]);
      const { resourceTemplates } = await c.listResourceTemplates();
      expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(["laval://document/{id}"]);
      const about: any = await c.readResource({ uri: "laval://about" });
      expect(about.contents[0].text).toContain("Indexed documents:");
      const recent: any = await c.readResource({ uri: "laval://updates/recent" });
      expect(recent.contents[0].mimeType).toBe("text/markdown");
      await c.close();
    });

    it("reads a document resource, and rejects unknown ones with -32602", async () => {
      const c = await connect(era);
      const s: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
      const hit = s.structuredContent.results[0];
      const r: any = await c.readResource({ uri: `laval://document/${hit.id}` });
      expect(r.contents).toHaveLength(1);
      expect(r.contents[0].text).toContain(hit.url);
      expect(r.contents[0].text).toContain(`# ${hit.title}`);
      for (const bad of ["laval://document/0000000000000000", "laval://document/not-an-id", "laval://nothing/here"]) {
        const err: any = await c.readResource({ uri: bad }).then(() => null, (e) => e);
        expect(err, bad).toBeTruthy();
        expect(err.code, bad).toBe(-32602);
      }
      await c.close();
    });

    it("explains documents that are not indexed instead of returning empty contents", async () => {
      const c = await connect(era);
      const id = "abcdef0123456789";
      await env.DB.prepare(
        "INSERT OR IGNORE INTO documents (id, url, source, kind, title, first_seen, last_seen, status) VALUES (?1, 'https://www.laval.ca/documents/999999/', 'wp:registry-document', 'council_document', 'Pending test', '2026-11-15', '2026-11-15', 'pending')",
      )
        .bind(id)
        .run();
      const r: any = await c.readResource({ uri: `laval://document/${id}` });
      expect(r.contents).toHaveLength(1);
      expect(r.contents[0].text).toContain("This document is not indexed yet");
      expect(r.contents[0].text).toContain("https://www.laval.ca/documents/999999/");
      await c.close();
    });

    it("offers five prompts that point at the tools", async () => {
      const c = await connect(era);
      const { prompts } = await c.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual(["laval_council_decisions", "laval_explain_document", "laval_find_bylaw", "laval_newcomer_guide", "laval_whats_new"]);
      const p: any = await c.getPrompt({ name: "laval_find_bylaw", arguments: { subject: "piscines" } });
      expect(p.messages[0].content.text).toContain("piscines");
      expect(p.messages[0].content.text).toContain("laval_search_documents");
      const w: any = await c.getPrompt({ name: "laval_whats_new", arguments: {} });
      expect(w.messages[0].content.text).toContain("laval_list_updates");
      const missing: any = await c.getPrompt({ name: "laval_find_bylaw", arguments: {} }).then(() => null, (e) => e);
      expect(missing?.code).toBe(-32602);
      const badDate: any = await c.getPrompt({ name: "laval_whats_new", arguments: { since: "yesterday" } }).then(() => null, (e) => e);
      expect(badDate?.code).toBe(-32602);
      await c.close();
    });

    it("attaches the document to the explain prompt, with completion", async () => {
      const c = await connect(era);
      const s: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
      const hit = s.structuredContent.results[0];
      const p: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: hit.url } });
      const res = p.messages.find((m: any) => m.content.type === "resource");
      expect(res.content.resource.uri).toBe(`laval://document/${hit.id}`);
      expect(res.content.resource.text).toContain(hit.url);
      const unknown: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: "https://example.com/x" } }).then(() => null, (e) => e);
      expect(unknown?.code).toBe(-32602);
      const byId: any = await c.complete({ ref: { type: "ref/resource", uri: "laval://document/{id}" }, argument: { name: "id", value: hit.id.slice(0, 3) } });
      expect(byId.completion.values).toContain(hit.id);
      const byTitle: any = await c.complete({ ref: { type: "ref/prompt", name: "laval_explain_document" }, argument: { name: "id_or_url", value: "neige" } });
      expect(byTitle.completion.values.length).toBeGreaterThan(0);
      await c.close();
    });
  });
}

// ---------- 2026-07-28 wire-level checks (server/discover, caching hints, HTTP errors) ----------
const V = "2026-07-28";
let rpcId = 0;
async function rpc(method: string, params: Record<string, unknown> = {}, opts: { version?: string; headerVersion?: string; name?: string } = {}) {
  const version = opts.version ?? V;
  const name = opts.name ?? (params.name as string | undefined) ?? (params.uri as string | undefined);
  const res = await call(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": opts.headerVersion ?? version,
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
          },
        },
      }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

describe("MCP 2026-07-28 wire format", () => {
  it("answers server/discover with versions, capabilities, identity and cache hints", async () => {
    const { status, body } = await rpc("server/discover");
    expect(status).toBe(200);
    const r = body.result;
    expect(r.resultType).toBe("complete");
    expect(r.supportedVersions).toContain(V);
    expect(Object.keys(r.capabilities)).toEqual(expect.arrayContaining(["tools", "resources", "prompts"]));
    const info = r._meta["io.modelcontextprotocol/serverInfo"];
    expect(info).toMatchObject({ name: "laval-mcp", version: "0.2.0" });
    expect(info.title).toBeTruthy();
    expect(info.description).toContain("Not affiliated");
    expect(r.instructions).toContain("laval://document/{id}");
    expect(r).toMatchObject({ ttlMs: 86_400_000, cacheScope: "public" });
  });

  it("puts the planned cache hints on every cacheable result", async () => {
    const day = { ttlMs: 86_400_000, cacheScope: "public" };
    for (const m of ["tools/list", "prompts/list", "resources/templates/list"]) expect((await rpc(m)).body.result, m).toMatchObject(day);
    expect((await rpc("resources/list")).body.result).toMatchObject({ ttlMs: 3_600_000, cacheScope: "public" });
    expect((await rpc("resources/read", { uri: "laval://about" })).body.result).toMatchObject({ ttlMs: 900_000, cacheScope: "public" });
    const id = ((await env.DB.prepare("SELECT id FROM documents WHERE status = 'indexed' LIMIT 1").first()) as any).id;
    expect((await rpc("resources/read", { uri: `laval://document/${id}` })).body.result).toMatchObject({ ttlMs: 3_600_000, cacheScope: "public" });
    const tool = (await rpc("tools/call", { name: "laval_list_updates", arguments: {} })).body.result;
    expect(tool.ttlMs).toBeUndefined();
  });

  it("returns spec errors over HTTP", async () => {
    const unsupported = await rpc("tools/list", {}, { version: "1900-01-01" });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe(-32022);
    expect(unsupported.body.error.data.supported).toContain(V);
    const mismatch = await rpc("tools/list", {}, { headerVersion: "2025-11-25" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe(-32020);
    const nameMismatch = await rpc("resources/read", { uri: "laval://about" }, { name: "laval://other" });
    expect(nameMismatch.status).toBe(400);
    expect(nameMismatch.body.error.code).toBe(-32020);
    const unknown = await rpc("nothing/here");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe(-32601);
  });
});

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
