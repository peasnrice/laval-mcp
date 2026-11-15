// Independent tests (tester, brief mcp-best-practices.md): output schemas, null-not-absent, errors,
// lastModified annotations, isoTimestamp, descriptions and wording, field vocabulary.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod/v4";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { INSTRUCTIONS, OUTPUT_SCHEMAS, isoTimestamp } from "../src/mcp";
import { runOpenData } from "../src/opendata";
import { FakeSite, makeEnv } from "./helpers";
import { FakeDQ, defaultDatasets } from "./opendata-fixtures";

const ORIGIN = "https://os.example.workers.dev";
const NOT_INDEXED_ID = "00000000deadbeef";
const ERAS = ["legacy", "modern"] as const;
const FORMATS = ["markdown", "json"] as const;
type Era = (typeof ERAS)[number];

const directFetch = async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
};
afterEach(() => vi.unstubAllGlobals());

const callWorker = (env: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), env, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect(env: any, era: Era) {
  const client = new Client({ name: "t", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(env) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const linksOf = (r: any) => r.content.filter((c: any) => c.type === "resource_link");

// ---------- schema walkers ----------

const defOf = (s: any) => s._zod?.def ?? s.def;
/** Every key the schema declares is present and not undefined, recursively; arrays are arrays. */
function missingKeys(schema: any, value: unknown, path = "$"): string[] {
  const def = defOf(schema);
  switch (def.type) {
    case "nullable":
      return value === null ? [] : missingKeys(def.innerType, value, path);
    case "optional":
    case "default":
    case "readonly":
      return missingKeys(def.innerType, value, path);
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return [`${path}: not an object`];
      const out: string[] = [];
      for (const [k, sub] of Object.entries(def.shape)) {
        if (!(k in (value as any))) out.push(`${path}.${k}: missing`);
        else if ((value as any)[k] === undefined) out.push(`${path}.${k}: undefined`);
        else out.push(...missingKeys(sub, (value as any)[k], `${path}.${k}`));
      }
      return out;
    }
    case "array":
      if (!Array.isArray(value)) return [`${path}: ${value === null ? "null" : typeof value} instead of an array`];
      return value.flatMap((v, i) => missingKeys(def.element, v, `${path}[${i}]`));
    case "record":
      return Object.entries(value as object).flatMap(([k, v]) => missingKeys(def.valueType, v, `${path}.${k}`));
    default:
      return value === undefined ? [`${path}: undefined`] : [];
  }
}

/** field name -> where it occurs and its base type / nullability. */
type Occ = { tool: string; path: string; base: string; nullable: boolean };
function vocabulary(): Map<string, Occ[]> {
  const out = new Map<string, Occ[]>();
  const base = (s: any): { base: string; nullable: boolean } => {
    let d = defOf(s);
    let nullable = false;
    while (["nullable", "optional", "default", "readonly"].includes(d.type)) {
      if (d.type === "nullable") nullable = true;
      d = defOf(d.innerType);
    }
    return { base: d.type === "enum" ? "string" : d.type === "null" ? "null" : d.type, nullable: nullable || d.type === "null" };
  };
  const walk = (tool: string, s: any, path: string) => {
    let d = defOf(s);
    while (["nullable", "optional", "default", "readonly"].includes(d.type)) d = defOf(d.innerType);
    if (d.type === "array") return walk(tool, d.element, `${path}[]`);
    if (d.type !== "object") return;
    for (const [k, sub] of Object.entries(d.shape)) {
      const list = out.get(k) ?? [];
      list.push({ tool, path: `${path}.${k}`, ...base(sub) });
      out.set(k, list);
      walk(tool, sub, `${path}.${k}`);
    }
  };
  for (const [tool, s] of Object.entries(OUTPUT_SCHEMAS)) walk(tool, s, "$");
  return out;
}

// ---------- wording checks (humanizer) ----------

const AI_WORDS = /\b(crucial|robust|seamless(ly)?|leverag\w*|enhanc\w*|delv\w*|pivotal|showcas\w*)\b/i;
function wordingProblems(s: string): string[] {
  const out: string[] = [];
  if (s.includes("—")) out.push(`em dash in: ${JSON.stringify(s.slice(Math.max(0, s.indexOf("—") - 40), s.indexOf("—") + 40))}`);
  const q = /[‘’“”]/.exec(s);
  if (q) out.push(`curly quote in: ${JSON.stringify(s.slice(Math.max(0, q.index - 40), q.index + 40))}`);
  const w = AI_WORDS.exec(s);
  if (w) out.push(`AI word "${w[0]}"`);
  return out;
}
/** The server's own words in a result: the text minus the data it quotes from documents. */
function serverWords(r: any): string {
  let t = textOf(r);
  const strip: string[] = [];
  const collect = (v: any, key = "") => {
    if (typeof v === "string") {
      if (["text", "title", "summary", "snippets", "query"].includes(key) && v.length) strip.push(v, v.slice(0, 300));
    } else if (Array.isArray(v)) v.forEach((x) => collect(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) collect(x, k);
  };
  collect(r.structuredContent);
  for (const s of strip.sort((a, b) => b.length - a.length)) t = t.split(s).join("");
  return t;
}

// ---------- fixtures ----------

let env: any;
let docId: string;
const seen: { label: string; r: any }[] = [];

beforeAll(async () => {
  vi.stubGlobal("fetch", directFetch);
  env = makeEnv().env;
  const site = new FakeSite();
  for (let i = 0; i < 5; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    if (!r.pending_left) break;
  }
  const r = await runOpenData(env, { fetch: new FakeDQ(defaultDatasets(new Date(), { permitsExtra: 60 })).fetch });
  for (const [k, v] of Object.entries(r.datasets as any)) expect((v as any).ok, k).toBe(true);
  vi.unstubAllGlobals();
  const raw = (env.DB as any).raw;
  docId = raw.prepare("SELECT id FROM documents WHERE status = 'indexed' ORDER BY text_length DESC LIMIT 1").get().id;
  // A known document without text: no date, but a stray date_precision; source_modified is a hash.
  raw
    .prepare(
      `INSERT INTO documents (id, url, source, kind, title, lang, published_on, date_precision, source_modified, first_seen, last_seen, status)
       VALUES (?, 'https://www.laval.ca/x/pending-doc/', 'wp:pages', 'page', 'Pending doc', 'fr', NULL, 'day', 'a3f1c9e07b2d4e88a3f1c9e07b2d4e88', '2026-11-01', '2026-11-01', 'pending')`,
    )
    .run(NOT_INDEXED_ID);
});

type Case = { tool: string; name: string; args: Record<string, unknown>; status: string; check?: (s: any) => void };
const A = "1 place du Souvenir";
const FAR = "1500 Montée Saint-François"; // in the address list, outside every district and zone
const CASES = (): Case[] => [
  { tool: "laval_search_documents", name: "found", args: { query: "déneigement" }, status: "found" },
  { tool: "laval_search_documents", name: "not_found", args: { query: "zorglub quinconce", since: "2031-01-01", kinds: ["by_law"] }, status: "not_found", check: (s) => expect(s).toMatchObject({ results: [], total: 0, next_offset: null, has_more: false }) },
  { tool: "laval_search_documents", name: "paged", args: { query: "déneigement", limit: 1, offset: 1 }, status: "found", check: (s) => expect(s.offset).toBe(1) },
  { tool: "laval_search_documents", name: "detailed", args: { query: "déneigement", detail: "detailed" }, status: "found" },
  { tool: "laval_list_updates", name: "found", args: { since: "2026-10-01", limit: 50 }, status: "found" },
  { tool: "laval_list_updates", name: "not_found", args: { since: "2031-01-01" }, status: "not_found", check: (s) => expect(s).toMatchObject({ results: [], updated: [], total: 0, next_offset: null }) },
  { tool: "laval_list_updates", name: "paged", args: { since: "2026-01-01", kinds: ["news_release", "public_notice", "by_law", "council_document", "page"], limit: 2, offset: 2 }, status: "found" },
  { tool: "laval_get_document", name: "found", args: { id_or_url: "@doc", max_chars: 1000 }, status: "found", check: (s) => expect(s.document.id).toBeTruthy() },
  { tool: "laval_get_document", name: "not_found", args: { id_or_url: "doesnotexist" }, status: "not_found", check: (s) => expect(s).toMatchObject({ document: null, text: null, total: 0, next_offset: null, has_more: false }) },
  { tool: "laval_get_document", name: "not_indexed", args: { id_or_url: NOT_INDEXED_ID }, status: "not_indexed", check: (s) => expect(s.document).toMatchObject({ id: NOT_INDEXED_ID, date: null, date_precision: null, updated_at: null, indexed_at: null }) },
  { tool: "laval_get_document", name: "paged", args: { id_or_url: "@doc", max_chars: 1000, offset: 1000 }, status: "found" },
  { tool: "laval_resolve_address", name: "found", args: { address: A }, status: "found", check: (s) => expect(s).toMatchObject({ match: "exact", address: { civic: 1 }, lot_number: null }) },
  { tool: "laval_resolve_address", name: "nearest_civic", args: { address: "22 rue Bonaparte" }, status: "found", check: (s) => expect(s.match).toBe("nearest_civic") },
  { tool: "laval_resolve_address", name: "ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s).toMatchObject({ address: null, match: null, district: null, zone: null, coordinates: null }) },
  { tool: "laval_resolve_address", name: "not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found", check: (s) => expect(s).toMatchObject({ address: null, candidates: [] }) },
  { tool: "laval_resolve_address", name: "outside layers", args: { address: FAR }, status: "found", check: (s) => expect(s).toMatchObject({ district: null, zone: null }) },
  { tool: "laval_get_councillor", name: "found by address", args: { address: A }, status: "found" },
  { tool: "laval_get_councillor", name: "found by district", args: { district: 12 }, status: "found", check: (s) => expect(s).toMatchObject({ address: null, match: null, phone: null }) },
  { tool: "laval_get_councillor", name: "unknown district", args: { district: "Atlantide" }, status: "not_found", check: (s) => expect(s.suggestions.length).toBeGreaterThan(0) },
  { tool: "laval_get_councillor", name: "ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s.councillor).toBeNull() },
  { tool: "laval_get_councillor", name: "not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found" },
  { tool: "laval_get_councillor", name: "outside districts", args: { address: FAR }, status: "not_found", check: (s) => expect(s).toMatchObject({ district: null, councillor: null }) },
  { tool: "laval_get_zoning", name: "found", args: { address: A }, status: "found", check: (s) => expect(s.zone).toEqual({ code: "T5.2-5807", number: "5807", type_milieu: "T5.2" }) },
  { tool: "laval_get_zoning", name: "ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s).toMatchObject({ zone: null, flags: [], attributes: null, bylaw_documents: [] }) },
  { tool: "laval_get_zoning", name: "not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found" },
  { tool: "laval_get_zoning", name: "outside zones", args: { address: FAR }, status: "not_found", check: (s) => expect(s).toMatchObject({ zone: null, flags: [] }) },
  { tool: "laval_get_roadwork", name: "found", args: { address: A }, status: "found", check: (s) => expect(s.results.length).toBeGreaterThan(0) },
  { tool: "laval_get_roadwork", name: "none nearby", args: { address: FAR }, status: "found", check: (s) => expect(s).toMatchObject({ results: [], total: 0 }) },
  { tool: "laval_get_roadwork", name: "ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s.results).toEqual([]) },
  { tool: "laval_get_roadwork", name: "not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found" },
  { tool: "laval_list_permits_near", name: "found", args: { address: A }, status: "found" },
  { tool: "laval_list_permits_near", name: "paged", args: { address: A, limit: 50, offset: 50 }, status: "found", check: (s) => expect(s).toMatchObject({ offset: 50, next_offset: null, has_more: false }) },
  { tool: "laval_list_permits_near", name: "none nearby", args: { address: FAR }, status: "found", check: (s) => expect(s).toMatchObject({ results: [], total: 0, next_offset: null, has_more: false }) },
  { tool: "laval_list_permits_near", name: "ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s).toMatchObject({ results: [], next_offset: null }) },
  { tool: "laval_list_permits_near", name: "not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found" },
  // Neighbourhood guide (tester, neighbourhood-guide.md): both modes and every miss.
  { tool: "laval_neighbourhood_guide", name: "address", args: { address: A }, status: "found", check: (s) => expect(s).toMatchObject({ place: { kind: "address", ex_ville: "Chomedey", name_match: null }, match: "exact", representation: { district: { number: "10" } } }) },
  { tool: "laval_neighbourhood_guide", name: "address far", args: { address: FAR, radius_m: 100 }, status: "found", check: (s) => expect(s).toMatchObject({ representation: null, place: { district: null } }) },
  { tool: "laval_neighbourhood_guide", name: "address ambiguous", args: { address: "100 rue Principale" }, status: "ambiguous", check: (s) => expect(s).toMatchObject({ place: null, representation: null, places: [], bike_paths: null, roadwork: null, city_news: [], newcomer_links: [] }) },
  { tool: "laval_neighbourhood_guide", name: "address not_found", args: { address: "12 rue Totalement Inexistante" }, status: "not_found", check: (s) => expect(s.place).toBeNull() },
  { tool: "laval_neighbourhood_guide", name: "ex-ville", args: { area: "Chomedey" }, status: "found", check: (s) => expect(s).toMatchObject({ place: { kind: "ex_ville", address: null, name_match: "exact" }, bike_paths: null, roadwork: null }) },
  { tool: "laval_neighbourhood_guide", name: "ex-ville typo", args: { area: "chomedy" }, status: "found", check: (s) => expect(s.place).toMatchObject({ ex_ville: "Chomedey", name_match: "approximate" }) },
  { tool: "laval_neighbourhood_guide", name: "district", args: { area: "district 10" }, status: "found", check: (s) => expect(s.place).toMatchObject({ kind: "district", district: { number: "10" }, ex_ville: null }) },
  { tool: "laval_neighbourhood_guide", name: "sector", args: { area: "sector 3" }, status: "found", check: (s) => expect(s.place).toMatchObject({ kind: "sector", planning_sector: { number: "3" } }) },
  { tool: "laval_neighbourhood_guide", name: "area ambiguous", args: { area: "sainte" }, status: "ambiguous", check: (s) => expect(s.candidates.length).toBeGreaterThan(1) },
  { tool: "laval_neighbourhood_guide", name: "other municipality", args: { area: "Montréal" }, status: "not_found", check: (s) => expect(s.suggestions.length).toBeGreaterThan(0) },
  { tool: "laval_neighbourhood_guide", name: "category filter", args: { address: A, categories: ["parks"] }, status: "found", check: (s) => expect(s.places.map((p: any) => p.category)).toEqual(["parks"]) },
];

const resolveArgs = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v === "@doc" ? docId : v]));

for (const era of ERAS) {
  describe(`structured results (${era})`, () => {
    let c: Client;
    beforeAll(async () => {
      c = await connect(env, era);
    });
    afterAll(async () => c.close());

    it("tools/list: every tool has an object outputSchema listing every field as required, recursively", async () => {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(OUTPUT_SCHEMAS).sort());
      const notRequired = (s: any, path: string): string[] => {
        if (!s || typeof s !== "object") return [];
        const out: string[] = [];
        if (s.properties) {
          for (const k of Object.keys(s.properties)) if (!(s.required ?? []).includes(k)) out.push(`${path}.${k}`);
          for (const [k, v] of Object.entries(s.properties)) out.push(...notRequired(v, `${path}.${k}`));
        }
        for (const key of ["items", "anyOf", "oneOf", "additionalProperties"]) {
          const v = s[key];
          if (Array.isArray(v)) v.forEach((x, i) => out.push(...notRequired(x, `${path}.${key}${i}`)));
          else if (v && typeof v === "object") out.push(...notRequired(v, `${path}.${key}`));
        }
        return out;
      };
      for (const t of tools) {
        expect(t.outputSchema, t.name).toBeDefined();
        expect(t.outputSchema!.type, t.name).toBe("object");
        expect(Object.keys(t.outputSchema!.properties ?? {}).sort(), t.name).toEqual(Object.keys(defOf((OUTPUT_SCHEMAS as any)[t.name]).shape).sort());
        expect(notRequired(t.outputSchema, t.name), t.name).toEqual([]);
      }
    });

    for (const format of FORMATS) {
      for (const k of CASES()) {
        it(`${k.tool} ${k.name} (${format})`, async () => {
          const r: any = await c.callTool({ name: k.tool, arguments: { ...resolveArgs(k.args), response_format: format } });
          seen.push({ label: `${era} ${format} ${k.tool} ${k.name}`, r });
          expect(r.isError, textOf(r)).toBeFalsy();
          const s = r.structuredContent;
          expect(s, "structuredContent").toBeDefined();
          const parsed = (OUTPUT_SCHEMAS as any)[k.tool].safeParse(s);
          expect(parsed.success ? [] : parsed.error.issues, "schema").toEqual([]);
          expect(missingKeys((OUTPUT_SCHEMAS as any)[k.tool], s), "every key present").toEqual([]);
          expect(s.status).toBe(k.status);
          if (k.status !== "found") expect(typeof s.message === "string" && s.message.length > 0, "message on a miss").toBe(true);
          expect(r.content[0].type).toBe("text");
          if (format === "json") expect(JSON.parse(r.content[0].text)).toStrictEqual(s);
          else {
            expect(r.content[0].text.length).toBeGreaterThan(0);
            expect(() => JSON.parse(r.content[0].text)).toThrow();
          }
          // Paging fields agree with each other.
          if ("next_offset" in s) {
            expect(s.has_more).toBe(s.next_offset !== null);
            if (s.next_offset !== null) expect(s.next_offset).toBeGreaterThan(s.offset);
            if (Array.isArray(s.results) && k.tool !== "laval_get_roadwork") {
              expect(s.offset).toBe((k.args.offset as number | undefined) ?? 0);
              if (s.next_offset !== null) expect(s.next_offset).toBe(s.offset + s.results.length);
              else expect(s.offset + s.results.length).toBeGreaterThanOrEqual(Math.min(s.total, s.offset));
            }
          }
          // Provenance on every result.
          expect(s.source.url).toMatch(/^https:\/\//);
          if (s.source.retrieved_at !== null) expect(isoTimestamp(s.source.retrieved_at)).toBe(s.source.retrieved_at);
          if (k.tool.match(/search|updates|get_document/)) expect(s.source).toMatchObject({ site: "https://www.laval.ca", dataset: null });
          else {
            expect(s.source.dataset).toBeTruthy();
            expect(s.source.version_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            for (const x of s.sources) expect(x.version_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(s.sources.map((x: any) => x.url)).toContain(s.source.url);
          }
          k.check?.(s);
        });
      }
    }

    it("paged search: following next_offset walks all results without repeats", async () => {
      const ids: string[] = [];
      let offset: number | null = 0;
      let total = -1;
      for (let n = 0; offset !== null && n < 20; n++) {
        const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", limit: 2, offset, response_format: "json" } });
        const s = r.structuredContent;
        if (total < 0) total = s.total;
        expect(s.total).toBe(total);
        ids.push(...s.results.map((x: any) => x.id));
        offset = s.next_offset;
      }
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(Math.min(total, 60 + 2));
    });

    it("resource_link blocks carry annotations.lastModified (ISO 8601) = updated_at, else indexed_at, else date", async () => {
      const calls: [string, any, string][] = [
        ["laval_search_documents", { query: "déneigement" }, "results"],
        ["laval_list_updates", { since: "2026-01-01", limit: 50 }, "results"],
        ["laval_get_zoning", { address: A }, "bylaw_documents"],
      ];
      for (const [name, args, field] of calls) {
        for (const format of FORMATS) {
          const r: any = await c.callTool({ name, arguments: { ...args, response_format: format } });
          const links = linksOf(r);
          expect(links.length, name).toBeGreaterThan(0);
          const docs = new Map(r.structuredContent[field].map((d: any) => [`laval://document/${d.id}`, d]));
          for (const l of links) {
            const d: any = docs.get(l.uri);
            expect(d, l.uri).toBeDefined();
            const want = d.updated_at ?? d.indexed_at ?? (d.date ? `${d.date}T00:00:00.000Z` : null);
            if (want === null) expect(l.annotations?.lastModified).toBeUndefined();
            else {
              expect(l.annotations?.lastModified, `${name} ${l.uri}`).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
              expect(Number.isNaN(Date.parse(l.annotations.lastModified))).toBe(false);
              expect(l.annotations.lastModified).toBe(want);
            }
          }
        }
      }
    });

    it("explain prompt: the embedded resource carries annotations.lastModified", async () => {
      const p: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: docId } });
      const res = p.messages[0].content;
      expect(res.type).toBe("resource");
      expect(res.annotations?.lastModified).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    });
  });
}

// ---------- isError only where the brief allows it ----------

const LEAKS = /no such table|sqlite|SQL|od_polygons|documents|TypeError|Error:|\bat \w+ \(|stack|undefined|null/i;

describe("isError only for the listed cases, with plain messages", () => {
  for (const era of ERAS) {
    it(`data not loaded: every address tool is an error saying so; document tools on an empty index are normal results (${era})`, async () => {
      const empty = makeEnv().env;
      const c = await connect(empty, era);
      for (const [name, args] of [
        ["laval_resolve_address", { address: A }],
        ["laval_get_councillor", { address: A }],
        ["laval_get_councillor", { district: 12 }],
        ["laval_get_zoning", { address: A }],
        ["laval_get_roadwork", { address: A }],
        ["laval_list_permits_near", { address: A }],
        ["laval_neighbourhood_guide", { address: A }],
        ["laval_neighbourhood_guide", { area: "Chomedey" }],
      ] as const) {
        const r: any = await c.callTool({ name, arguments: args });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/isn't loaded into this service yet/);
        expect(textOf(r), name).not.toMatch(LEAKS);
      }
      for (const [name, args, status] of [
        ["laval_search_documents", { query: "déneigement" }, "not_found"],
        ["laval_list_updates", {}, "not_found"],
        ["laval_get_document", { id_or_url: "0123456789abcdef" }, "not_found"],
      ] as const) {
        const r: any = await c.callTool({ name, arguments: args });
        expect(r.isError, name).toBeFalsy();
        expect(r.structuredContent.status, name).toBe(status);
        expect(missingKeys((OUTPUT_SCHEMAS as any)[name], r.structuredContent), name).toEqual([]);
        expect(r.structuredContent.source.retrieved_at, name).toBeNull();
      }
      await c.close();
    });

    it(`get_councillor with both or neither of address/district is an error that says what to do (${era})`, async () => {
      const c = await connect(env, era);
      for (const args of [{}, { address: A, district: 12 }, { response_format: "json" }]) {
        const r: any = await c.callTool({ name: "laval_get_councillor", arguments: args });
        expect(r.isError, JSON.stringify(args)).toBe(true);
        expect(textOf(r)).toMatch(/exactly one of `address` or `district`/);
      }
      await c.close();
    });
  }

  it("DB failures are errors with the generic message only", async () => {
    vi.stubGlobal("fetch", directFetch);
    const broken = makeEnv().env;
    await runOpenData(broken, { fetch: new FakeDQ().fetch, datasets: ["addresses", "districts", "zoning", "roadwork", "permits", "sectors"] as any });
    vi.unstubAllGlobals();
    const raw = (broken.DB as any).raw;
    raw.exec("DROP TABLE od_polygons");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const spyLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const c = await connect(broken, "modern");
    const r1: any = await c.callTool({ name: "laval_get_councillor", arguments: { address: A } });
    const r2: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: A, response_format: "json" } });
    raw.exec("DROP TABLE documents");
    const r3: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
    const r4: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "0123456789abcdef", response_format: "json" } });
    const r5: any = await c.callTool({ name: "laval_list_updates", arguments: {} });
    for (const [i, r] of [r1, r2, r4, r5].entries()) {
      expect(r.isError, `${i}: ${JSON.stringify(r).slice(0, 600)}`).toBe(true);
      expect(textOf(r), String(i)).toMatch(/temporarily unavailable\. Please try again later/);
      expect(textOf(r), String(i)).not.toMatch(LEAKS);
      expect(r.content.length, String(i)).toBe(1);
    }
    // Search with the FTS table gone: hybridSearch swallows the failure, so the DB error reads as "no match".
    expect(r3.isError, `search on a broken DB: ${textOf(r3).slice(0, 120)}`).toBe(true);
    spy.mockRestore();
    spyLog.mockRestore();
    await c.close();
  });
});

// ---------- isoTimestamp ----------

describe("isoTimestamp", () => {
  it("site-local wall-clock times are America/Toronto, across both DST changes", () => {
    const cases: [string, string][] = [
      ["2026-01-15T12:00:00", "2026-01-15T17:00:00.000Z"], // EST
      ["2026-07-01 12:00:00", "2026-07-01T16:00:00.000Z"], // EDT
      ["2026-07-01T12:00", "2026-07-01T16:00:00.000Z"],
      ["2026-03-08 01:59:59", "2026-03-08T06:59:59.000Z"], // last EST second
      ["2026-03-08 03:00:00", "2026-03-08T07:00:00.000Z"], // first EDT second
      ["2026-03-07 23:30:00", "2026-03-08T04:30:00.000Z"], // the day before, crossing UTC midnight
      ["2026-11-01 00:30:00", "2026-11-01T04:30:00.000Z"], // EDT
      ["2026-11-01 02:00:00", "2026-11-01T07:00:00.000Z"], // EST again
      ["2026-11-01 03:15:00", "2026-11-01T08:15:00.000Z"],
      ["2026-12-31T23:59:59", "2027-01-01T04:59:59.000Z"],
      ["2025-11-02T01:00:00", expect.stringMatching(/^2025-11-02T0[56]:00:00\.000Z$/) as any], // repeated hour: either is fine
    ];
    for (const [input, want] of cases) expect(isoTimestamp(input), input).toEqual(want);
    // The skipped hour (02:30 on 2026-03-08 doesn't exist) still gives a timestamp on that morning.
    expect(isoTimestamp("2026-03-08 02:30:00")).toMatch(/^2026-03-08T0[67]:30:00\.000Z$/);
  });

  it("timestamps with a zone are kept as the same instant", () => {
    expect(isoTimestamp("2026-11-15T10:20:30Z")).toBe("2026-11-15T10:20:30.000Z");
    expect(isoTimestamp("2026-11-15T10:20:30.123Z")).toBe("2026-11-15T10:20:30.123Z");
    expect(isoTimestamp("2026-11-15T10:20:30+02:00")).toBe("2026-11-15T08:20:30.000Z");
    expect(isoTimestamp("2026-07-01T12:00:00-04:00")).toBe("2026-07-01T16:00:00.000Z");
    expect(isoTimestamp("  2026-11-15T10:20:30Z  ")).toBe("2026-11-15T10:20:30.000Z");
  });

  it("date-only values become midnight UTC of that day", () => {
    expect(isoTimestamp("2026-03-08")).toBe("2026-03-08T00:00:00.000Z");
    expect(isoTimestamp("2026-11-01")).toBe("2026-11-01T00:00:00.000Z");
    expect(isoTimestamp("2024-02-29")).toBe("2024-02-29T00:00:00.000Z");
  });

  it("garbage, hashes and impossible dates give null", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "not a date",
      "a3f1c9e07b2d4e88a3f1c9e07b2d4e88",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "deadbeefdeadbeef",
      "20261115",
      "2026-13-01",
      "2026-00-10",
      "2026-11-15T25:00:00",
      "2026-11-15T10:61:00Z",
      "2026-11-15 10:20:30 EST",
      "15/11/2026",
      "1731628800",
    ]) {
      expect(isoTimestamp(bad as any), String(bad)).toBeNull();
    }
  });

  it("calendar-impossible days give null, not a rolled-over date", () => {
    for (const bad of ["2026-02-30", "2026-02-29", "2026-04-31", "2026-02-30T10:00:00", "2026-02-30T10:00:00Z"]) expect(isoTimestamp(bad), bad).toBeNull();
  });
});

// ---------- descriptions and wording ----------

describe("descriptions and wording", () => {
  let tools: any[] = [];
  let prompts: any[] = [];
  let resources: any[] = [];
  beforeAll(async () => {
    const c = await connect(env, "modern");
    tools = (await c.listTools()).tools;
    prompts = (await c.listPrompts()).prompts;
    resources = [...(await c.listResources()).resources, ...(await c.listResourceTemplates()).resourceTemplates];
    await c.close();
  });

  it("every tool description has at least 3 sentences, names a sibling for when not to use it, and explains null", () => {
    for (const t of tools) {
      const sentences = t.description.split(/(?<=[.!?])\s+(?=[A-Z"(])/).filter((s: string) => /[.!?]$/.test(s.trim()));
      expect(sentences.length, t.name).toBeGreaterThanOrEqual(3);
      expect(t.description, t.name).toMatch(/Do not use it/);
      expect(t.description, t.name).toMatch(/null/i);
    }
  });

  it("every input parameter has a description", () => {
    for (const t of tools) {
      for (const [k, p] of Object.entries<any>(t.inputSchema.properties ?? {})) {
        expect(typeof p.description === "string" && p.description.length > 5, `${t.name}.${k}`).toBe(true);
      }
    }
  });

  it("no em dash, curly quotes or AI words in instructions, descriptions, titles and schema text", () => {
    const strings: [string, string][] = [["INSTRUCTIONS", INSTRUCTIONS]];
    const walk = (label: string, v: any) => {
      if (typeof v === "string") strings.push([label, v]);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(`${label}[${i}]`, x));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (["description", "title"].includes(k) || typeof x === "object") walk(`${label}.${k}`, x);
    };
    for (const t of tools) walk(t.name, { title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations });
    for (const p of prompts) walk(p.name, p);
    for (const r of resources) walk(r.name, r);
    const problems = strings.flatMap(([label, s]) => wordingProblems(s).map((p) => `${label}: ${p}`));
    expect(problems).toEqual([]);
  });

  it("no em dash, curly quotes or AI words in the server's own result text", () => {
    expect(seen.length).toBeGreaterThan(50);
    const problems = seen.flatMap(({ label, r }) => [
      ...(label.includes(" json ") ? [] : wordingProblems(serverWords(r))).map((p) => `${label} text: ${p}`),
      ...(typeof r.structuredContent?.message === "string" ? wordingProblems(r.structuredContent.message).map((p) => `${label} message: ${p}`) : []),
    ]);
    expect(problems).toEqual([]);
  });
});

// ---------- field vocabulary ----------

describe("field vocabulary", () => {
  const vocab = vocabulary();
  const describeOcc = (o: Occ[]) => o.map((x) => `${x.tool}${x.path.slice(1)}: ${x.base}${x.nullable ? "|null" : ""}`);

  it("the same field name has the same base type in every tool and at every depth", () => {
    const names = ["id", "title", "url", "kind", "kind_label", "date", "date_precision", "updated_at", "indexed_at", "parent_id", "status", "message", "total", "offset", "next_offset", "has_more", "source", "sources", "version_date", "retrieved_at", "dataset", "site", "licence", "publisher", "address", "match", "notes", "candidates", "suggestions", "district", "zone", "radius_m", "since", "results", "ex_ville", "civic", "letter", "street", "x", "y", "category", "type", "distance_m", "councillor"];
    const clashes: string[] = [];
    for (const n of names) {
      const occ = vocab.get(n);
      expect(occ, n).toBeDefined();
      if (new Set(occ!.map((o) => o.base)).size > 1) clashes.push(`${n}: ${describeOcc(occ!).join("; ")}`);
    }
    expect(clashes).toEqual([]);
  });

  it("nullability agrees for shared fields", () => {
    const nullable = ["date", "updated_at", "indexed_at", "next_offset", "message", "version_date", "retrieved_at", "match", "letter", "parent_id"];
    const never = ["url", "id", "total", "offset", "has_more", "radius_m", "notes", "candidates", "suggestions", "sources", "results"];
    for (const n of nullable) for (const o of vocab.get(n)!) expect(o.nullable, `${o.tool}${o.path}`).toBe(true);
    for (const n of never) for (const o of vocab.get(n)!) expect(o.nullable, `${o.tool}${o.path}`).toBe(false);
  });

  it("paged tools all have total, offset, next_offset and has_more; no leftover old names", () => {
    for (const t of ["laval_search_documents", "laval_list_updates", "laval_get_document", "laval_list_permits_near"]) {
      const keys = Object.keys(defOf((OUTPUT_SCHEMAS as any)[t]).shape);
      for (const k of ["total", "offset", "next_offset", "has_more"]) expect(keys, `${t}.${k}`).toContain(k);
    }
    for (const old of ["total_chars", "match_quality", "data_date", "zone_number", "at", "published_on", "source_modified", "alt_url"]) expect(vocab.has(old), old).toBe(false);
  });

  it("schemas parse their own descriptions as zod objects (sanity)", () => {
    for (const s of Object.values(OUTPUT_SCHEMAS)) expect(s).toBeInstanceOf(z.ZodObject);
  });
});
