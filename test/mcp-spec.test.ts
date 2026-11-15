// Independent spec tests for resources, prompts, resource_links, discover and cache hints (MCP 2026-07-28).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { FakeSite, makeEnv } from "./helpers";

const ORIGIN = "https://spec.example.workers.dev";
const V26 = "2026-07-28";
const V25 = "2025-11-25";

let main: any; // crawled fixtures + seeded edge-case documents
let empty: any; // fresh, empty index
let broken: any; // DB that throws internal-looking errors

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const callWith = (env: any) => (req: Request) => worker.fetch(req, env, ctx);

function seed(env: any, d: { id: string; url: string; title: string; kind?: string; date?: string; status?: string; text?: string; chunks?: string[]; summary?: string }) {
  const db = env.DB.raw;
  db.prepare(
    `INSERT INTO documents (id, url, source, kind, title, summary, published_on, date_precision, first_seen, last_seen, status, text_length, chunk_count)
     VALUES (?, ?, 'wp:press-release', ?, ?, ?, ?, 'day', '2026-11-01', '2026-11-01', ?, ?, ?)`,
  ).run(d.id, d.url, d.kind ?? "news_release", d.title, d.summary ?? null, d.date ?? "2026-11-01", d.status ?? "indexed", d.text?.length ?? 0, d.chunks?.length ?? 0);
  if (d.text !== undefined) db.prepare("INSERT INTO document_text (doc_id, text) VALUES (?, ?)").run(d.id, d.text);
  (d.chunks ?? []).forEach((t, i) => db.prepare("INSERT INTO chunks (id, doc_id, seq, text) VALUES (?, ?, ?, ?)").run(`${d.id}-${i}`, d.id, i, t));
}
const hex16 = (n: number, prefix = "") => prefix + n.toString(16).padStart(16 - prefix.length, "0");

// Long document: 250k chars in paragraphs.
const PARA = "Article. " + "Lorem ipsum dolor sit amet consectetur. ".repeat(24);
const LONG_TEXT = Array.from({ length: 1000 }, (_, i) => `${i}: ${PARA}`).join("\n\n");
const LONG_ID = "feedfacefeedface";

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: unknown) => {
    throw new Error(`direct fetch attempted: ${String(input)}`);
  });
  main = makeEnv().env;
  const site = new FakeSite();
  for (let i = 0; i < 5; i++) {
    const r = await runCrawl(main, { trigger: "admin", fetcher: site, maxIndex: 100 });
    if (!r.pending_left) break;
  }
  seed(main, { id: LONG_ID, url: "https://www.laval.ca/documents/long/", title: "Very long document", text: LONG_TEXT, chunks: [LONG_TEXT.slice(0, 500)] });
  // LIKE-escaping fixtures
  seed(main, { id: "aaaa000000000001", url: "https://www.laval.ca/x/percent/", title: "Taux de 100% atteint", text: "x" });
  seed(main, { id: "aaaa000000000002", url: "https://www.laval.ca/x/under_score/", title: "Plan A_B", text: "x" });
  seed(main, { id: "aaaa000000000003", url: "https://www.laval.ca/x/backslash/", title: "Chemin C:\\dossier", text: "x" });
  seed(main, { id: "aaaa000000000004", url: "https://www.laval.ca/x/plain/", title: "Plan AxB et 100 pourcent", text: "x" });
  // Not-indexed statuses
  for (const [i, status] of ["pending", "gone", "empty", "error", "too_large"].entries()) {
    seed(main, { id: hex16(i + 1, "bbbb"), url: `https://www.laval.ca/x/status-${status}/`, title: `Status ${status}`, status });
  }
  // 15 searchable docs with huge titles (search trimming) dated far in the future (list_updates trimming)
  for (let i = 0; i < 50; i++) {
    seed(main, {
      id: hex16(i, "cccc"),
      url: `https://www.laval.ca/x/zorglub-${i}/`,
      title: `Zorglub ${i} ` + "T".repeat(2500),
      date: `2031-01-${String((i % 28) + 1).padStart(2, "0")}`,
      text: `zorglub quinconce ${i}`,
      chunks: [`zorglub quinconce ${i}`],
    });
  }
  empty = makeEnv().env;
  broken = makeEnv().env;
  const realPrepare = broken.DB.prepare;
  broken.DB.prepare = (sql: string) => {
    if (/FROM documents|document_text|FROM meta|kv/i.test(sql)) throw new Error("D1_ERROR: SQLITE_CORRUPT secret-internal-detail at /srv/db");
    return realPrepare(sql);
  };
});
afterAll(() => vi.unstubAllGlobals());

async function connect(env: any, era: "legacy" | "modern") {
  const client = new Client({ name: "spec", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: V26 } } });
  const f = (input: any, init?: any) => callWith(env)(new Request(input, init));
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: f as any }));
  return client;
}
const err = <T>(p: Promise<T>) => p.then(() => null as any, (e) => e);
const texts = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const links = (r: any) => r.content.filter((c: any) => c.type === "resource_link");

let rpcId = 0;
async function rpc(env: any, method: string, params: Record<string, unknown> = {}, o: { version?: string; header?: string | null; name?: string | null; legacy?: boolean } = {}) {
  const version = o.version ?? (o.legacy ? V25 : V26);
  const name = o.name === null ? undefined : (o.name ?? (params.name as string) ?? (params.uri as string));
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (o.header !== null) headers["MCP-Protocol-Version"] = o.header ?? version;
  if (!o.legacy) {
    headers["Mcp-Method"] = method;
    if (name) headers["Mcp-Name"] = name;
  }
  const meta = o.legacy
    ? {}
    : { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "spec", version: "1" } } };
  const res = await callWith(env)(
    new Request(`${ORIGIN}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, ...meta } }) }),
  );
  const raw = await res.text();
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    const m = /data: (.*)/.exec(raw);
    body = m ? JSON.parse(m[1]) : raw;
  }
  return { status: res.status, body };
}

for (const era of ["legacy", "modern"] as const) {
  describe(`spec: resources (${era})`, () => {
    it("resources/list has exactly the two fixed markdown resources, no documents", async () => {
      const c = await connect(main, era);
      const { resources } = await c.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual(["laval://about", "laval://updates/recent"]);
      for (const r of resources) expect(r.mimeType).toBe("text/markdown");
      for (const uri of ["laval://about", "laval://updates/recent"]) {
        const r: any = await c.readResource({ uri });
        expect(r.contents).toHaveLength(1);
        expect(r.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
        expect(r.contents[0].text.length).toBeGreaterThan(20);
      }
      await c.close();
    });

    it("template laval://document/{id} reads title, type, date, official URL and text", async () => {
      const c = await connect(main, era);
      const { resourceTemplates } = await c.listResourceTemplates();
      expect(resourceTemplates).toHaveLength(1);
      expect(resourceTemplates[0]).toMatchObject({ uriTemplate: "laval://document/{id}", mimeType: "text/markdown" });
      const doc = main.DB.raw.prepare("SELECT d.*, t.text FROM documents d JOIN document_text t ON t.doc_id = d.id WHERE status='indexed' AND d.id NOT LIKE 'aaaa%' AND d.id NOT LIKE 'cccc%' AND d.id != ? LIMIT 1").get(LONG_ID);
      const r: any = await c.readResource({ uri: `laval://document/${doc.id}` });
      const t = r.contents[0].text as string;
      expect(r.contents[0].mimeType).toBe("text/markdown");
      expect(t.startsWith(`# ${doc.title}\n`)).toBe(true);
      expect(t).toContain(doc.url);
      expect(t).toMatch(/News release|Public notice|By-law|Council|Page|document/i);
      expect(t).toContain(doc.published_on ?? "date unknown");
      expect(t).toContain(String(doc.text).trim().slice(0, 200));
      await c.close();
    });

    it("unknown, malformed, uppercase, traversal-ish and other-scheme URIs give -32602", async () => {
      const c = await connect(main, era);
      const bad = [
        "laval://document/0000000000000000",
        "laval://document/FEEDFACEFEEDFACE",
        "laval://document/feedfacefeedfac",
        "laval://document/feedfacefeedfaceX",
        "laval://document/",
        "laval://document/../about",
        "laval://document/%2e%2e%2fabout",
        "laval://document/feedfacefeedface/extra",
        "laval://document/feedface%00feedface",
        "laval://unknown",
        "https://www.laval.ca/",
        "file:///etc/passwd",
      ];
      for (const uri of bad) {
        const e = await err(c.readResource({ uri }));
        expect(e, uri).toBeTruthy();
        expect(e.code, uri).toBe(-32602);
      }
      await c.close();
    });

    it("not-indexed documents return an explanation with the original link", async () => {
      const c = await connect(main, era);
      for (const [i, status] of ["pending", "gone", "empty", "error", "too_large"].entries()) {
        const r: any = await c.readResource({ uri: `laval://document/${hex16(i + 1, "bbbb")}` });
        expect(r.contents).toHaveLength(1);
        expect(r.contents[0].text).toContain(`https://www.laval.ca/x/status-${status}/`);
        expect(r.contents[0].text).toMatch(/This document (is not indexed yet|was removed|has no extractable text|could not be retrieved|is too large)/);
      }
      await c.close();
    });

    it("very long documents are truncated ~100k with a correct laval_get_document offset", async () => {
      const c = await connect(main, era);
      const r: any = await c.readResource({ uri: `laval://document/${LONG_ID}` });
      const t: string = r.contents[0].text;
      expect(t.length).toBeLessThan(102_000);
      expect(t.length).toBeGreaterThan(90_000);
      const m = /_Truncated at (\d+) of (\d+) characters: read the rest with laval_get_document \(id ([0-9a-f]+), offset=(\d+)\)\._$/.exec(t);
      expect(m, t.slice(-300)).toBeTruthy();
      const [, shown, total, id, offset] = m!;
      expect(Number(total)).toBe(LONG_TEXT.length);
      expect(id).toBe(LONG_ID);
      // The body shown must end exactly where offset starts.
      const body = t.slice(t.indexOf("\n\n") + 2, t.lastIndexOf("\n\n_Truncated"));
      expect(body.length).toBe(Number(shown));
      expect(LONG_TEXT.slice(0, Number(offset)).trim()).toBe(body);
      // Continuing with the tool picks up right after.
      const next: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: LONG_ID, offset: Number(offset), max_chars: 1000 } });
      expect(texts(next)).toContain(LONG_TEXT.slice(Number(offset), Number(offset) + 1000).trim().slice(0, 100));
      await c.close();
    });

    it("completion on the id variable returns matching indexed ids only", async () => {
      const c = await connect(main, era);
      const ref = { type: "ref/resource" as const, uri: "laval://document/{id}" };
      const a: any = await c.complete({ ref, argument: { name: "id", value: "aaaa" } });
      expect(a.completion.values.sort()).toEqual(["aaaa000000000001", "aaaa000000000002", "aaaa000000000003", "aaaa000000000004"]);
      const up: any = await c.complete({ ref, argument: { name: "id", value: "AAAA" } });
      expect(up.completion.values).toHaveLength(4);
      const pending: any = await c.complete({ ref, argument: { name: "id", value: "bbbb" } });
      expect(pending.completion.values).toEqual([]);
      await c.close();
    });

    it("id completion with a non-hex value (zzz) returns no ids", async () => {
      const c = await connect(main, era);
      const r: any = await c.complete({ ref: { type: "ref/resource", uri: "laval://document/{id}" }, argument: { name: "id", value: "zzz" } });
      expect(r.completion.values).toEqual([]);
      await c.close();
    });
  });

  describe(`spec: prompts (${era})`, () => {
    it("lists exactly the five prompts with the specified arguments", async () => {
      const c = await connect(main, era);
      const { prompts } = await c.listPrompts();
      const args = Object.fromEntries(prompts.map((p) => [p.name, Object.fromEntries((p.arguments ?? []).map((a) => [a.name, !!a.required]))]));
      expect(args).toEqual({
        laval_whats_new: { since: false, topic: false },
        laval_find_bylaw: { subject: true },
        laval_council_decisions: { subject: false, since: false },
        laval_explain_document: { id_or_url: true },
        laval_newcomer_guide: { address_or_area: true },
      });
      await c.close();
    });

    it("valid arguments produce a user message", async () => {
      const c = await connect(main, era);
      const cases: [string, Record<string, string>, string[]][] = [
        ["laval_whats_new", {}, ["laval_list_updates", "30 days"]],
        ["laval_whats_new", { since: "2026-10-01", topic: "parcs" }, ["since=2026-10-01", "parcs", "laval_search_documents"]],
        ["laval_find_bylaw", { subject: "piscines" }, ["piscines", "by_law"]],
        ["laval_council_decisions", {}, ["council_document", "laval_list_updates"]],
        ["laval_council_decisions", { subject: "budget", since: "2026-01-01" }, ["budget", "since=2026-01-01", "laval_search_documents"]],
      ];
      for (const [name, args, want] of cases) {
        const p: any = await c.getPrompt({ name, arguments: args });
        expect(p.messages.length, name).toBeGreaterThan(0);
        expect(p.messages[0].role).toBe("user");
        for (const w of want) expect(p.messages[0].content.text, `${name} ${w}`).toContain(w);
      }
      await c.close();
    });

    it("missing/invalid arguments and unknown prompts give -32602", async () => {
      const c = await connect(main, era);
      const bad: [string, Record<string, string>][] = [
        ["laval_find_bylaw", {}],
        ["laval_find_bylaw", { subject: "x" }],
        ["laval_find_bylaw", { subject: "y".repeat(201) }],
        ["laval_whats_new", { since: "2026-1-1" }],
        ["laval_whats_new", { topic: "t".repeat(201) }],
        ["laval_council_decisions", { since: "soon" }],
        ["laval_explain_document", {}],
        ["laval_explain_document", { id_or_url: "abc" }],
        ["laval_explain_document", { id_or_url: "0000000000000000" }],
        ["laval_explain_document", { id_or_url: "https://example.com/nope" }],
        ["laval_nope", {}],
      ];
      for (const [name, args] of bad) {
        const e = await err(c.getPrompt({ name, arguments: args }));
        expect(e, `${name} ${JSON.stringify(args)}`).toBeTruthy();
        expect(e.code, `${name} ${JSON.stringify(args)}`).toBe(-32602);
      }
      await c.close();
    });

    it("odd characters in arguments pass through intact", async () => {
      const c = await connect(main, era);
      const odd = 'a"b`c ${x} \\n\n# Heading <script>é😀 ]]> %_';
      for (const [name, key] of [["laval_find_bylaw", "subject"], ["laval_whats_new", "topic"], ["laval_council_decisions", "subject"]]) {
        const p: any = await c.getPrompt({ name, arguments: { [key]: odd } });
        expect(p.messages[0].content.type).toBe("text");
        expect(p.messages[0].content.text, name).toContain(odd);
      }
      await c.close();
    });

    it("explain_document embeds the document as a resource block (by id, URL, URL without slash)", async () => {
      const c = await connect(main, era);
      const doc = main.DB.raw.prepare("SELECT * FROM documents WHERE id = 'aaaa000000000001'").get();
      for (const v of [doc.id, doc.url, doc.url.slice(0, -1), `  ${doc.id} `]) {
        const p: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: v } });
        const res = p.messages.find((m: any) => m.content.type === "resource");
        expect(res, v).toBeTruthy();
        expect(res.content.resource).toMatchObject({ uri: `laval://document/${doc.id}`, mimeType: "text/markdown" });
        expect(res.content.resource.text).toContain(doc.url);
        expect(res.content.resource.text).toContain(`# ${doc.title}`);
      }
      // Pending document: embeds the explanation, not empty text.
      const pend: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: hex16(1, "bbbb") } });
      expect(pend.messages.find((m: any) => m.content.type === "resource").content.resource.text).toContain("not indexed yet");
      await c.close();
    });

    it("explain_document completion: id prefix and LIKE-escaped title/URL search", async () => {
      const c = await connect(main, era);
      const ref = { type: "ref/prompt" as const, name: "laval_explain_document" };
      const comp = async (value: string) => ((await c.complete({ ref, argument: { name: "id_or_url", value } })) as any).completion.values as string[];
      expect(await comp("aaaa00000000000")).toHaveLength(4);
      expect(await comp("100%")).toEqual(["https://www.laval.ca/x/percent/"]);
      expect(await comp("A_B")).toEqual(["https://www.laval.ca/x/under_score/"]); // "_" must not match "AxB"
      expect(await comp("C:\\dossier")).toEqual(["https://www.laval.ca/x/backslash/"]);
      // Bare wildcard chars must match only literal occurrences (title or URL).
      const lit = (ch: string) => (urls: string[]) => {
        expect(urls.length).toBeGreaterThan(0);
        for (const u of urls) {
          const d = main.DB.raw.prepare("SELECT title, url FROM documents WHERE url = ?").get(u);
          expect(d.title.includes(ch) || d.url.includes(ch), `${ch} -> ${u}`).toBe(true);
        }
      };
      lit("%")(await comp("%"));
      lit("_")(await comp("_"));
      lit("\\")(await comp("\\"));
      expect(await comp("under_score")).toEqual(["https://www.laval.ca/x/under_score/"]);
      await c.close();
    });

    it("explain_document completion searches titles for hex-looking words (cafe, bed, face)", async () => {
      const c = await connect(main, era);
      seedOnce();
      const r: any = await c.complete({ ref: { type: "ref/prompt", name: "laval_explain_document" }, argument: { name: "id_or_url", value: "cafe" } });
      expect(r.completion.values).toContain("https://www.laval.ca/x/cafe-du-parc/");
      await c.close();
    });
  });

  describe(`spec: tools (${era})`, () => {
    it("read-only tools, unchanged, in order", async () => {
      const c = await connect(main, era);
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(["laval_search_documents", "laval_list_updates", "laval_get_document", "laval_resolve_address", "laval_get_councillor", "laval_get_zoning", "laval_get_roadwork", "laval_list_permits_near", "laval_neighbourhood_guide"]);
      for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      await c.close();
    });

    it("search: one resource_link per result, in order, pointing at laval://document/{id}", async () => {
      const c = await connect(main, era);
      const j: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
      const ids = j.structuredContent.results.map((x: any) => x.id);
      expect(links(j).map((l: any) => l.uri)).toEqual(ids.map((id: string) => `laval://document/${id}`));
      const md: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
      expect(md.content[0].type).toBe("text");
      expect(links(md).map((l: any) => l.uri)).toEqual(ids.map((id: string) => `laval://document/${id}`));
      for (const l of links(md)) expect(l).toMatchObject({ mimeType: "text/markdown" });
      // Citations are still in the text
      for (const u of j.structuredContent.results.map((r: any) => r.url)) expect(texts(md)).toContain(u);
      // Every link resolves
      const r: any = await c.readResource({ uri: links(md)[0].uri });
      expect(r.contents[0].text).toContain(j.structuredContent.results[0].url);
      await c.close();
    });

    it("search trimmed for length: links match exactly the results shown", async () => {
      const c = await connect(main, era);
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "zorglub quinconce", limit: 15, since: "2031-01-01" } });
      const t = texts(r);
      expect(t).toMatch(/more omitted for length/);
      const shownIds = [...t.matchAll(/id `([0-9a-f]{16})`/g)].map((m) => m[1]);
      expect(shownIds.length).toBeGreaterThan(0);
      expect(shownIds.length).toBeLessThan(15);
      expect(links(r).map((l: any) => l.uri)).toEqual(shownIds.map((id) => `laval://document/${id}`));
      const off = Number(/use offset=(\d+)/.exec(t)![1]);
      expect(off).toBe(shownIds.length);
      await c.close();
    });

    it("list_updates trimmed for length: links match exactly the results shown", async () => {
      const c = await connect(main, era);
      const r: any = await c.callTool({ name: "laval_list_updates", arguments: { since: "2031-01-01", limit: 50, kinds: ["news_release"] } });
      const t = texts(r);
      expect(t).toMatch(/more omitted for length/);
      const shownIds = [...t.matchAll(/id `([0-9a-f]{16})`/g)].map((m) => m[1]);
      expect(shownIds.length).toBeLessThan(50);
      expect(links(r).map((l: any) => l.uri)).toEqual(shownIds.map((id) => `laval://document/${id}`));
      expect(t.length).toBeLessThanOrEqual(25_000 + 200);
      await c.close();
    });

    it("list_updates (untrimmed) has one link per listed row", async () => {
      const c = await connect(main, era);
      const j: any = await c.callTool({ name: "laval_list_updates", arguments: { since: "2026-10-01", response_format: "json", limit: 50 } });
      expect(links(j).map((l: any) => l.uri)).toEqual(j.structuredContent.results.map((x: any) => `laval://document/${x.id}`));
      await c.close();
    });
  });
}

let seeded = false;
function seedOnce() {
  if (seeded) return;
  seeded = true;
  seed(main, { id: "dddd000000000001", url: "https://www.laval.ca/x/cafe-du-parc/", title: "Le cafe du parc", text: "x" });
}

describe("spec: empty index", () => {
  for (const era of ["legacy", "modern"] as const) {
    it(`works sensibly with nothing indexed (${era})`, async () => {
      const c = await connect(empty, era);
      const about: any = await c.readResource({ uri: "laval://about" });
      expect(about.contents[0].text).toContain("Indexed documents: 0");
      expect(about.contents[0].text).toContain("never");
      const recent: any = await c.readResource({ uri: "laval://updates/recent" });
      expect(recent.contents).toHaveLength(1);
      expect(recent.contents[0].text).toMatch(/Nothing indexed since/);
      const s: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "parc" } });
      expect(s.isError).toBeFalsy();
      expect(links(s)).toEqual([]);
      const comp: any = await c.complete({ ref: { type: "ref/resource", uri: "laval://document/{id}" }, argument: { name: "id", value: "a" } });
      expect(comp.completion.values).toEqual([]);
      const e = await err(c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: "0123456789abcdef" } }));
      expect(e?.code).toBe(-32602);
      await c.close();
    });
  }
});

describe("spec: no internal details leak", () => {
  for (const era of ["legacy", "modern"] as const) {
    it(`DB errors give generic errors in resources/prompts and empty completions, without leaking the raw message (${era})`, async () => {
      const c = await connect(broken, era);
      const tool: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "0123456789abcdef" } });
      expect(tool.isError).toBe(true);
      expect(texts(tool)).not.toMatch(/SQLITE|D1_ERROR|secret-internal|\/srv/);
      const msgs: string[] = [];
      for (const [label, p] of [
        ["read about", () => c.readResource({ uri: "laval://about" })],
        ["read recent", () => c.readResource({ uri: "laval://updates/recent" })],
        ["read document", () => c.readResource({ uri: "laval://document/0123456789abcdef" })],
        ["get explain prompt", () => c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: "0123456789abcdef" } })],
      ] as const) {
        const e = await err((p as () => Promise<unknown>)());
        expect(e, label).toBeTruthy();
        msgs.push(`${label}: ${e.message} ${JSON.stringify(e.data ?? "")}`);
      }
      for (const m of msgs) expect(m).not.toMatch(/SQLITE|D1_ERROR|secret-internal|\/srv/);
      // Completions swallow DB errors and return an empty list.
      const completion: any = await c.complete({ ref: { type: "ref/resource", uri: "laval://document/{id}" }, argument: { name: "id", value: "a" } });
      expect(completion.completion.values).toEqual([]);
      expect(JSON.stringify(completion)).not.toMatch(/SQLITE|D1_ERROR|secret-internal|\/srv/);
      await c.close();
    });
  }
});

describe("spec: 2026-07-28 wire", () => {
  it("server/discover", async () => {
    const { status, body } = await rpc(main, "server/discover");
    expect(status).toBe(200);
    const r = body.result;
    expect(r.supportedVersions).toContain(V26);
    expect(r.capabilities).toHaveProperty("tools");
    expect(r.capabilities).toHaveProperty("resources");
    expect(r.capabilities).toHaveProperty("prompts");
    const info = r._meta?.["io.modelcontextprotocol/serverInfo"];
    expect(info).toBeTruthy();
    expect(typeof info.name).toBe("string");
    expect(info.title).toBeTruthy();
    expect(info.version).toBe("0.2.0");
    expect(info.description).toBeTruthy();
    expect(typeof r.instructions).toBe("string");
    expect(r.instructions.length).toBeGreaterThan(50);
    expect(r.ttlMs).toBe(86_400_000);
    expect(r.cacheScope).toBe("public");
  });

  it("cache hints per method", async () => {
    const want: [string, Record<string, unknown>, number][] = [
      ["tools/list", {}, 86_400_000],
      ["prompts/list", {}, 86_400_000],
      ["resources/templates/list", {}, 86_400_000],
      ["resources/list", {}, 3_600_000],
      ["resources/read", { uri: "laval://about" }, 900_000],
      ["resources/read", { uri: "laval://updates/recent" }, 900_000],
      ["resources/read", { uri: `laval://document/${LONG_ID}` }, 3_600_000],
      ["resources/read", { uri: `laval://document/${hex16(1, "bbbb")}` }, 3_600_000],
    ];
    for (const [m, p, ttl] of want) {
      const { status, body } = await rpc(main, m, p);
      expect(status, m).toBe(200);
      expect(body.result, `${m} ${JSON.stringify(p)}`).toMatchObject({ ttlMs: ttl, cacheScope: "public" });
    }
  });

  it("non-cacheable results carry no cache hints", async () => {
    const tool = await rpc(main, "tools/call", { name: "laval_search_documents", arguments: { query: "parc" } });
    expect(tool.status).toBe(200);
    expect(tool.body.result.ttlMs).toBeUndefined();
    expect(tool.body.result.cacheScope).toBeUndefined();
    const prompt = await rpc(main, "prompts/get", { name: "laval_find_bylaw", arguments: { subject: "piscines" } });
    expect(prompt.status).toBe(200);
    expect(prompt.body.result.messages).toBeTruthy();
    expect(prompt.body.result.ttlMs).toBeUndefined();
    expect(prompt.body.result.cacheScope).toBeUndefined();
  });

  it("unknown resource over the wire is a -32602 error, never empty contents", async () => {
    const r = await rpc(main, "resources/read", { uri: "laval://document/0000000000000000" });
    expect(r.body.result).toBeUndefined();
    expect(r.body.error.code).toBe(-32602);
  });

  it("2025-era (legacy) results carry no cache hints", async () => {
    const c = await connect(main, "legacy");
    const t: any = await c.listTools();
    expect(t.ttlMs).toBeUndefined();
    const r: any = await c.readResource({ uri: "laval://about" });
    expect(r.ttlMs).toBeUndefined();
    await c.close();
  });

  it("unsupported version: 400 / -32022 with data.supported", async () => {
    const r = await rpc(main, "tools/list", {}, { version: "2099-01-01" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe(-32022);
    expect(r.body.error.data.supported).toContain(V26);
  });

  it("header/_meta version mismatch: 400 / -32020", async () => {
    const r = await rpc(main, "prompts/list", {}, { header: "2026-01-01" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe(-32020);
  });

  it("Mcp-Name mismatch: 400 / -32020 (resources/read, prompts/get, tools/call)", async () => {
    for (const [m, p] of [
      ["resources/read", { uri: "laval://about" }],
      ["prompts/get", { name: "laval_find_bylaw", arguments: { subject: "piscines" } }],
      ["tools/call", { name: "laval_list_updates", arguments: {} }],
    ] as const) {
      const r = await rpc(main, m, p as any, { name: "something-else" });
      expect(r.status, m).toBe(400);
      expect(r.body.error.code, m).toBe(-32020);
    }
  });

  it("unknown method: 404 / -32601", async () => {
    const r = await rpc(main, "resources/frobnicate");
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe(-32601);
  });

  it("GET and DELETE /mcp: 405", async () => {
    expect((await callWith(main)(new Request(`${ORIGIN}/mcp`))).status).toBe(405);
    expect((await callWith(main)(new Request(`${ORIGIN}/mcp`, { method: "DELETE" }))).status).toBe(405);
  });

  it("landing page mentions prompts in FR and EN", async () => {
    const fr = await (await callWith(main)(new Request(`${ORIGIN}/?lang=fr`))).text();
    const en = await (await callWith(main)(new Request(`${ORIGIN}/?lang=en`))).text();
    expect(fr).toContain("expliquer un document");
    expect(en).toContain("explain a document");
  });
});
