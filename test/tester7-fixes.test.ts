// Independent tests (tester 7): permit_address rename, isoTimestamp validity, search DB-failure handling.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { OUTPUT_SCHEMAS, isoTimestamp } from "../src/mcp";
import { runOpenData } from "../src/opendata";
import { hybridSearch, isFtsQueryError } from "../src/search";
import { FakeSite, fakeAI, makeEnv } from "./helpers";
import { FakeDQ, defaultDatasets } from "./opendata-fixtures";

const ORIGIN = "https://os.example.workers.dev";
const A = "1 place du Souvenir";
const GENERIC = /temporarily unavailable\. Please try again later/;
const LEAKS = /no such table|sqlite|SQL|D1_ERROR|fts5|chunks|documents table|TypeError|Error:|\bat \w+ \(|stack|both failed|locked|busy/i;

const directFetch = async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
};
afterEach(() => vi.restoreAllMocks());

const callWorker = (env: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), env, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect(env: any) {
  const client = new Client({ name: "t7", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(env) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const defOf = (s: any) => s._zod?.def ?? s.def;
const quiet = () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
};

/** A D1 wrapper: counts statements by SQL and throws `err` for statements whose SQL matches `when`. */
function wrapDB(db: any, rules: { when: RegExp; err: () => Error }[] = []) {
  const calls: string[] = [];
  const wrapStmt = (stmt: any, sql: string): any => {
    const guard = (fn: string) => async (...a: any[]) => {
      calls.push(sql);
      const rule = rules.find((r) => r.when.test(sql));
      if (rule) throw rule.err();
      return stmt[fn](...a);
    };
    return {
      bind: (...args: any[]) => wrapStmt(stmt.bind(...args), sql),
      all: guard("all"),
      first: guard("first"),
      run: guard("run"),
      raw: guard("raw"),
      runSync: (...a: any[]) => stmt.runSync(...a),
    };
  };
  return {
    calls,
    db: { ...db, raw: db.raw, prepare: (sql: string) => wrapStmt(db.prepare(sql), sql), batch: db.batch.bind(db), exec: db.exec.bind(db) },
  };
}
const MATCH = /chunks_fts MATCH/;
const PROBE = /SELECT 1 FROM documents LIMIT 1/;
const DOCS_BY_IDS = /FROM documents WHERE id IN/;
const failingAI = () => fakeAI({ failEmbeddings: true }) as any;

let env: any;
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
});

// ---------- 1. permit_address ----------

describe("list_permits_near: permit_address", () => {
  let c: Client;
  beforeAll(async () => {
    c = await connect(env);
  });
  afterAll(async () => c.close());

  it("each result has exactly the schema keys: permit_address present, no `address`", async () => {
    const r: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: A, limit: 50, response_format: "json" } });
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent;
    expect(s.results.length).toBeGreaterThan(0);
    const want = Object.keys(defOf(defOf(defOf((OUTPUT_SCHEMAS as any).laval_list_permits_near).shape.results).element).shape).sort();
    for (const p of s.results) {
      expect(Object.keys(p).sort()).toEqual(want);
      expect("address" in p).toBe(false);
      expect(p.permit_address === null || typeof p.permit_address === "string").toBe(true);
    }
    expect(s.results.some((p: any) => typeof p.permit_address === "string" && p.permit_address.length > 0)).toBe(true);
    // The top-level address is still the looked-up address object.
    expect(s.address).toMatchObject({ civic: 1, label: expect.any(String) });
  });

  it("markdown still shows each permit's address", async () => {
    const [j, m]: any[] = await Promise.all([
      c.callTool({ name: "laval_list_permits_near", arguments: { address: A, limit: 10, response_format: "json" } }),
      c.callTool({ name: "laval_list_permits_near", arguments: { address: A, limit: 10 } }),
    ]);
    const md = textOf(m);
    const addrs = j.structuredContent.results.map((p: any) => p.permit_address).filter(Boolean);
    expect(addrs.length).toBeGreaterThan(0);
    for (const a of addrs) expect(md, a).toContain(a);
    expect(md).not.toMatch(/\bundefined\b/);
  });

  it("no tool output schema or runtime result has an `address` field that isn't the address object", async () => {
    const bad: string[] = [];
    const walkSchema = (tool: string, s: any, path: string) => {
      let d = defOf(s);
      while (["nullable", "optional", "default", "readonly"].includes(d.type)) d = defOf(d.innerType);
      if (d.type === "array") return walkSchema(tool, d.element, `${path}[]`);
      if (d.type !== "object") return;
      for (const [k, sub] of Object.entries<any>(d.shape)) {
        if (k === "address") {
          let x = defOf(sub);
          while (["nullable", "optional"].includes(x.type)) x = defOf(x.innerType);
          if (x.type !== "object" || !("civic" in x.shape)) bad.push(`${tool}${path}.address (schema ${x.type})`);
        }
        walkSchema(tool, sub, `${path}.${k}`);
      }
    };
    for (const [t, s] of Object.entries(OUTPUT_SCHEMAS)) walkSchema(t, s, "");
    const walkValue = (tool: string, v: any, path: string) => {
      if (Array.isArray(v)) return v.forEach((x, i) => walkValue(tool, x, `${path}[${i}]`));
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries<any>(v)) {
        if (k === "address" && x !== null && !(typeof x === "object" && typeof x.civic === "number")) bad.push(`${tool}${path}.address = ${JSON.stringify(x)}`);
        walkValue(tool, x, `${path}.${k}`);
      }
    };
    const calls: [string, any][] = [
      ["laval_resolve_address", { address: A }],
      ["laval_get_councillor", { address: A }],
      ["laval_get_councillor", { district: 12 }],
      ["laval_get_zoning", { address: A }],
      ["laval_get_roadwork", { address: A }],
      ["laval_list_permits_near", { address: A, limit: 50 }],
      ["laval_list_permits_near", { address: "100 rue Principale" }],
      ["laval_search_documents", { query: "déneigement" }],
      ["laval_list_updates", { since: "2026-01-01", limit: 50 }],
    ];
    for (const [name, args] of calls) {
      const r: any = await c.callTool({ name, arguments: { ...args, response_format: "json" } });
      expect(r.isError, name).toBeFalsy();
      walkValue(name, r.structuredContent, "");
    }
    expect(bad).toEqual([]);
  });

  it("no runtime result carries keys its schema doesn't declare (would hide a half-done rename)", async () => {
    const extra: string[] = [];
    const walk = (tool: string, s: any, v: any, path: string) => {
      let d = defOf(s);
      while (["nullable", "optional", "default", "readonly"].includes(d.type)) d = defOf(d.innerType);
      if (v === null || v === undefined) return;
      if (d.type === "array" && Array.isArray(v)) return v.forEach((x, i) => walk(tool, d.element, x, `${path}[${i}]`));
      if (d.type !== "object" || typeof v !== "object") return;
      for (const k of Object.keys(v)) {
        if (!(k in d.shape)) extra.push(`${tool}${path}.${k}`);
        else walk(tool, d.shape[k], v[k], `${path}.${k}`);
      }
    };
    for (const [name, args] of [
      ["laval_list_permits_near", { address: A, limit: 50 }],
      ["laval_get_roadwork", { address: A }],
      ["laval_get_zoning", { address: A }],
      ["laval_resolve_address", { address: A }],
    ] as const) {
      const r: any = await c.callTool({ name, arguments: { ...args, response_format: "json" } });
      walk(name, (OUTPUT_SCHEMAS as any)[name], r.structuredContent, "");
    }
    expect(extra).toEqual([]);
  });
});

describe("field vocabulary across all tools (every field name)", () => {
  type Occ = { tool: string; path: string; base: string; nullable: boolean };
  const vocab = new Map<string, Occ[]>();
  const base = (s: any) => {
    let d = defOf(s);
    let nullable = false;
    while (["nullable", "optional", "default", "readonly"].includes(d.type)) {
      if (d.type === "nullable") nullable = true;
      d = defOf(d.innerType);
    }
    return { base: d.type === "enum" ? "string" : d.type, nullable: nullable || d.type === "null" };
  };
  const walk = (tool: string, s: any, path: string) => {
    let d = defOf(s);
    while (["nullable", "optional", "default", "readonly"].includes(d.type)) d = defOf(d.innerType);
    if (d.type === "array") return walk(tool, d.element, `${path}[]`);
    if (d.type !== "object") return;
    for (const [k, sub] of Object.entries(d.shape)) {
      vocab.set(k, [...(vocab.get(k) ?? []), { tool, path: `${path}.${k}`, ...base(sub) }]);
      walk(tool, sub, `${path}.${k}`);
    }
  };
  for (const [tool, s] of Object.entries(OUTPUT_SCHEMAS)) walk(tool, s, "");

  it("no field name has two base types anywhere (null-only fields excepted)", () => {
    const clashes: string[] = [];
    for (const [n, occ] of vocab) {
      const bases = new Set(occ.map((o) => o.base).filter((b) => b !== "null"));
      if (bases.size > 1) clashes.push(`${n}: ${occ.map((o) => `${o.tool}${o.path}=${o.base}`).join("; ")}`);
    }
    expect(clashes).toEqual([]);
  });

  it("permit_address appears only in list_permits_near results, and `address` is always the address object", () => {
    expect(vocab.get("permit_address")!.map((o) => `${o.tool}${o.path}`)).toEqual(["laval_list_permits_near.results[].permit_address"]);
    // Top level everywhere, except the neighbourhood guide, where the address sits inside `place` (spec: place.address | null).
    for (const o of vocab.get("address")!) {
      expect(o, `${o.tool}${o.path}`).toMatchObject({ base: "object", nullable: true });
      expect(o.path, o.tool).toBe(o.tool === "laval_neighbourhood_guide" ? ".place.address" : ".address");
    }
  });
});

// ---------- 2. isoTimestamp ----------

describe("isoTimestamp: impossible dates/times and edge formats", () => {
  it("leap years: 2028-02-29 and 2000-02-29 valid; 2026-02-29 and 2100-02-29 invalid", () => {
    expect(isoTimestamp("2028-02-29")).toBe("2028-02-29T00:00:00.000Z");
    expect(isoTimestamp("2000-02-29")).toBe("2000-02-29T00:00:00.000Z");
    expect(isoTimestamp("2028-02-29T12:00:00Z")).toBe("2028-02-29T12:00:00.000Z");
    expect(isoTimestamp("2028-02-29T12:00:00")).toBe("2028-02-29T17:00:00.000Z");
    for (const bad of ["2026-02-29", "2100-02-29", "2100-02-29T12:00:00Z", "2026-02-29T12:00:00", "2100-02-29 00:00:00", "2026-02-29T00:00:00+05:30", "1900-02-29"]) {
      expect(isoTimestamp(bad), bad).toBeNull();
    }
  });

  it("zone offsets", () => {
    const cases: [string, string | null][] = [
      ["2026-11-15T10:00:00+05:30", "2026-11-15T04:30:00.000Z"],
      ["2026-11-15T10:00:00-04:00", "2026-11-15T14:00:00.000Z"],
      ["2026-11-15T10:00:00Z", "2026-11-15T10:00:00.000Z"],
      ["2026-11-15T10:00:00+00:00", "2026-11-15T10:00:00.000Z"],
      ["2026-11-15T10:00:00-00:00", "2026-11-15T10:00:00.000Z"],
      ["2026-11-15T10:00:00+23:59", "2026-11-14T10:01:00.000Z"],
      ["2026-11-15T10:00:00-23:59", "2026-11-16T09:59:00.000Z"],
      ["2026-11-15T10:00+05:30", "2026-11-15T04:30:00.000Z"],
      ["2026-11-15T10:00:00+24:00", null],
      ["2026-11-15T10:00:00+05:60", null],
      ["2026-11-15T10:00:00+0530", null],
      ["2026-11-15T10:00:00+05", null],
      ["2026-11-15T10:00:00 +05:30", null],
      ["2026-01-01T02:00:00+05:30", "2025-12-31T20:30:00.000Z"], // crosses the year in UTC
    ];
    for (const [input, want] of cases) expect(isoTimestamp(input), input).toBe(want);
  });

  it("fractional seconds", () => {
    expect(isoTimestamp("2026-11-15T10:20:30.5Z")).toBe("2026-11-15T10:20:30.500Z");
    expect(isoTimestamp("2026-11-15T10:20:30.123456Z")).toBe("2026-11-15T10:20:30.123Z");
    expect(isoTimestamp("2026-11-15T10:20:30.999-05:00")).toBe("2026-11-15T15:20:30.999Z");
    expect(isoTimestamp("2026-11-15T10:20:30.Z")).toBeNull();
    expect(isoTimestamp("2026-11-15T10:20Z")).toBe("2026-11-15T10:20:00.000Z");
  });

  it("lowercase t / z: either the correct instant or null, never a different instant", () => {
    for (const [input, want] of [
      ["2026-11-15t10:20:30z", "2026-11-15T10:20:30.000Z"],
      ["2026-11-15T10:20:30z", "2026-11-15T10:20:30.000Z"],
      ["2026-11-15t10:20:30Z", "2026-11-15T10:20:30.000Z"],
      ["2026-11-15t10:20:30", "2026-11-15T15:20:30.000Z"],
    ]) {
      const got = isoTimestamp(input);
      expect([null, want], `${input} -> ${got}`).toContain(got);
    }
  });

  it("leading/trailing whitespace is ignored in every form", () => {
    expect(isoTimestamp(" 2026-11-14T10:07:19 ")).toBe("2026-11-14T15:07:19.000Z");
    expect(isoTimestamp("\t2026-11-15\n")).toBe("2026-11-15T00:00:00.000Z");
    expect(isoTimestamp("  2026-11-15T10:00:00+05:30  ")).toBe("2026-11-15T04:30:00.000Z");
    expect(isoTimestamp(" 2026-02-29 ")).toBeNull();
  });

  it("impossible clock times give null", () => {
    for (const bad of ["2026-11-15T24:00:00Z", "2026-11-15T23:60:00Z", "2026-11-15T23:59:60Z", "2026-11-15T23:59:60", "2026-11-15 24:00", "2026-04-31T10:00:00Z", "2026-06-31", "2026-11-00", "2026-11-32"]) {
      expect(isoTimestamp(bad), bad).toBeNull();
    }
  });

  it("America/Toronto DST 2026: gap (Mar 8, 02:00-03:00) and overlap (Nov 1, 01:00-02:00)", () => {
    // Gap: no such local time; whichever offset is used, it lands on that morning.
    for (const t of ["02:00:00", "02:30:00", "02:59:59"]) {
      const got = isoTimestamp(`2026-03-08 ${t}`);
      expect(got, t).toMatch(/^2026-03-08T0[67]:[0-5]\d:[0-5]\d\.000Z$/);
    }
    // Overlap: 01:30 happens twice (05:30Z EDT, 06:30Z EST); either is fine.
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(isoTimestamp("2026-11-01T01:30:00"));
    expect(["2026-11-01T05:00:00.000Z", "2026-11-01T06:00:00.000Z"]).toContain(isoTimestamp("2026-11-01 01:00:00"));
    expect(["2026-11-01T05:59:59.000Z", "2026-11-01T06:59:59.000Z"]).toContain(isoTimestamp("2026-11-01 01:59:59"));
    expect(isoTimestamp("2026-11-01 00:59:59")).toBe("2026-11-01T04:59:59.000Z");
  });

  it("every local time in 2026 (each 20 min, every minute around DST) round-trips to the same Toronto wall clock", () => {
    const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const local = (iso: string) => fmt.format(new Date(iso)).replace(" ", "T");
    const pad = (n: number) => String(n).padStart(2, "0");
    const wrong: string[] = [];
    const check = (y: number, mo: number, d: number, h: number, mi: number) => {
      const s = `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00`;
      const got = isoTimestamp(s);
      if (got === null) return wrong.push(`${s} -> null`);
      if (s.startsWith("2026-03-08T02:")) return; // nonexistent hour
      if (local(got) !== s) wrong.push(`${s} -> ${got} (= ${local(got)} local)`);
    };
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 20 * 60_000) {
      const d = new Date(t);
      check(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
    }
    for (const [mo, d] of [[3, 8], [11, 1]]) for (let m = 0; m < 6 * 60; m++) check(2026, mo, d, Math.floor(m / 60), m % 60);
    expect(wrong.slice(0, 20)).toEqual([]);
  });

  it("real-world WordPress values convert; WordPress zero dates, null and garbage give null", () => {
    expect(isoTimestamp("2026-11-14T10:07:19")).toBe("2026-11-14T15:07:19.000Z");
    expect(isoTimestamp("2026-06-03T08:15:00")).toBe("2026-06-03T12:15:00.000Z");
    expect(isoTimestamp("2026-11-14 10:07:19")).toBe("2026-11-14T15:07:19.000Z");
    for (const bad of [null, undefined, "", "0000-00-00 00:00:00", "0000-00-00T00:00:00", "0000-00-00", "2026-11-14T10:07:19+05:30x", "x2026-11-14", "2026-1-5", "2026-11-14T10:07:19.000", "Sat, 14 Nov 2026 10:07:19 GMT", "2026-11-14T10", "NaN", "Infinity"]) {
      expect(isoTimestamp(bad as any), String(bad)).toBeNull();
    }
  });
});

// ---------- 3. search DB failure ----------

describe("search: FTS syntax error vs DB failure", () => {
  const q = (query: string, extra: Record<string, unknown> = {}) => ({ query, limit: 6, offset: 0, ...extra });

  it("isFtsQueryError classification", () => {
    for (const m of ['D1_ERROR: fts5: syntax error near "AND"', "fts5: syntax error near \"\"", "unterminated string", "malformed MATCH expression: [x]", "unknown special query: foo"]) {
      expect(isFtsQueryError(new Error(m)), m).toBe(true);
    }
    for (const m of ["D1_ERROR: SQLITE_BUSY: database is locked", "D1_ERROR: no such table: chunks_fts", "fts5: SQLITE_CORRUPT_VTAB", "D1_ERROR: Network connection lost.", "D1_ERROR: SQLITE_IOERR", "D1 DB is overloaded. Requests queued for too long.", "D1_ERROR: no such table: chunks_fts: SQLITE_ERROR"]) {
      expect(isFtsQueryError(new Error(m)), m).toBe(false);
    }
  });

  it("FTS5 syntax error: vector-only results, degraded false (same as before)", async () => {
    quiet();
    const healthy = await hybridSearch(env, q("déneigement"));
    const { db } = wrapDB(env.DB, [{ when: MATCH, err: () => new Error('D1_ERROR: fts5: syntax error near "OR"') }]);
    const r = await hybridSearch({ ...env, DB: db }, q("déneigement"));
    expect(healthy.hits.length).toBeGreaterThan(0);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.degraded).toBe(false);
    const c = await connect({ ...env, DB: db });
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
    expect(t.isError).toBeFalsy();
    expect(t.structuredContent).toMatchObject({ status: "found", degraded: false });
    await c.close();
  });

  for (const msg of ["D1_ERROR: SQLITE_BUSY: database is locked", "D1_ERROR: Network connection lost.", "D1_ERROR: no such table: chunks_fts"]) {
    it(`real DB error on the keyword query (${msg}) -> isError, generic message, no internals`, async () => {
      quiet();
      const { db } = wrapDB(env.DB, [{ when: MATCH, err: () => new Error(msg) }]);
      await expect(hybridSearch({ ...env, DB: db }, q("déneigement"))).rejects.toThrow();
      const c = await connect({ ...env, DB: db });
      for (const format of ["markdown", "json"]) {
        const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: format } });
        expect(t.isError, format).toBe(true);
        expect(textOf(t)).toMatch(GENERIC);
        expect(textOf(t)).not.toMatch(LEAKS);
        expect(t.content.length).toBe(1);
      }
      await c.close();
    });
  }

  it("dropped chunks_fts table -> isError, generic", async () => {
    quiet();
    const e = makeEnv().env;
    (e.DB as any).raw.exec("DROP TABLE chunks_fts");
    const c = await connect(e);
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
    expect(t.isError).toBe(true);
    expect(textOf(t)).toMatch(GENERIC);
    expect(textOf(t)).not.toMatch(LEAKS);
    await c.close();
  });

  it("vector search failing, FTS OK -> results with degraded true (and the markdown says so)", async () => {
    quiet();
    const e = { ...env, AI: failingAI() };
    const r = await hybridSearch(e, q("déneigement"));
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.degraded).toBe(true);
    const c = await connect(e);
    const j: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
    expect(j.isError).toBeFalsy();
    expect(j.structuredContent).toMatchObject({ status: "found", degraded: true });
    const m: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
    expect(textOf(m)).toMatch(/Semantic search is unavailable/);
    await c.close();
  });

  it("vector failing and FTS syntax error -> isError, generic", async () => {
    quiet();
    const { db } = wrapDB(env.DB, [{ when: MATCH, err: () => new Error("fts5: syntax error near \"\"") }]);
    const e = { ...env, AI: failingAI(), DB: db };
    await expect(hybridSearch(e, q("déneigement"))).rejects.toThrow();
    const c = await connect(e);
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
    expect(t.isError).toBe(true);
    expect(textOf(t)).toMatch(GENERIC);
    expect(textOf(t)).not.toMatch(LEAKS);
    await c.close();
  });

  it("vector failing and FTS DB error -> isError, generic", async () => {
    quiet();
    const { db } = wrapDB(env.DB, [{ when: MATCH, err: () => new Error("D1_ERROR: SQLITE_BUSY") }]);
    const c = await connect({ ...env, AI: failingAI(), DB: db });
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement" } });
    expect(t.isError).toBe(true);
    expect(textOf(t)).not.toMatch(LEAKS);
    await c.close();
  });

  it("vector failing and a stop-word-only query (no FTS query): normal not_found, degraded true", async () => {
    quiet();
    const c = await connect({ ...env, AI: failingAI() });
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "le la", response_format: "json" } });
    expect(t.isError).toBeFalsy();
    expect(t.structuredContent).toMatchObject({ status: "not_found", results: [], degraded: true });
    await c.close();
  });

  it("genuine no-match on a healthy DB: normal not_found; the probe runs exactly once", async () => {
    const { db, calls } = wrapDB(env.DB);
    const args = { query: "zorglub quinconce", since: "2031-01-01", kinds: ["by_law"] };
    const r = await hybridSearch({ ...env, DB: db }, q(args.query, args) as any);
    expect(r).toMatchObject({ hits: [], total: 0 });
    expect(calls.filter((s) => PROBE.test(s)).length).toBe(1);
    expect(calls.filter((s) => DOCS_BY_IDS.test(s)).length).toBe(0);
    const c = await connect({ ...env, DB: db });
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { ...args, response_format: "json" } });
    expect(t.isError).toBeFalsy();
    expect(t.structuredContent).toMatchObject({ status: "not_found", results: [], total: 0, degraded: false });
    await c.close();
  });

  it("candidates exist: the probe does not run (only the documents lookup)", async () => {
    const { db, calls } = wrapDB(env.DB);
    const r = await hybridSearch({ ...env, DB: db }, q("déneigement"));
    expect(r.hits.length).toBeGreaterThan(0);
    expect(calls.filter((s) => PROBE.test(s)).length).toBe(0);
    expect(calls.filter((s) => DOCS_BY_IDS.test(s)).length).toBe(1);
    expect(calls.filter((s) => MATCH.test(s)).length).toBe(1);
  });

  it("candidates exist but all are filtered out (status/kind/date): still not_found, no probe needed", async () => {
    const { db, calls } = wrapDB(env.DB);
    const r = await hybridSearch({ ...env, DB: db }, q("déneigement", { since: "2031-01-01" }));
    expect(r.hits).toEqual([]);
    expect(calls.filter((s) => PROBE.test(s)).length + calls.filter((s) => DOCS_BY_IDS.test(s)).length).toBeGreaterThanOrEqual(1);
  });

  it("probe failing on a no-candidate query -> isError, not a fake not_found", async () => {
    quiet();
    const { db } = wrapDB(env.DB, [{ when: PROBE, err: () => new Error("D1_ERROR: SQLITE_IOERR: disk I/O error") }]);
    const c = await connect({ ...env, DB: db });
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "zorglub quinconce", since: "2031-01-01", kinds: ["by_law"] } });
    expect(t.isError).toBe(true);
    expect(textOf(t)).toMatch(GENERIC);
    expect(textOf(t)).not.toMatch(LEAKS);
    await c.close();
  });

  it("empty index (fresh DB): not_found, not an error", async () => {
    const c = await connect(makeEnv().env);
    const t: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "déneigement", response_format: "json" } });
    expect(t.isError).toBeFalsy();
    expect(t.structuredContent.status).toBe("not_found");
    await c.close();
  });
});

describe("get_zoning when its by-law search fails", () => {
  for (const [label, rules, ai] of [
    ["keyword DB error", [{ when: MATCH, err: () => new Error("D1_ERROR: SQLITE_BUSY") }], undefined],
    ["both searches fail", [{ when: MATCH, err: () => new Error("fts5: syntax error") }], failingAI],
    ["documents lookup fails", [{ when: DOCS_BY_IDS, err: () => new Error("D1_ERROR: SQLITE_IOERR") }], undefined],
  ] as const) {
    it(`${label}: the zoning answer is still found, with no by-law documents`, async () => {
      quiet();
      const { db } = wrapDB(env.DB, rules as any);
      const e = { ...env, DB: db, ...(ai ? { AI: ai() } : {}) };
      const c = await connect(e);
      const j: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: A, response_format: "json" } });
      expect(j.isError, textOf(j)).toBeFalsy();
      expect(j.structuredContent).toMatchObject({ status: "found", zone: { code: "T5.2-5807" }, bylaw_documents: [] });
      const m: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: A } });
      expect(m.isError).toBeFalsy();
      expect(textOf(m)).toMatch(/Search the by-laws with laval_search_documents/);
      expect(textOf(m)).not.toMatch(LEAKS);
      await c.close();
    });
  }

  it("healthy: get_zoning lists by-law documents (control)", async () => {
    const c = await connect(env);
    const j: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: A, response_format: "json" } });
    expect(j.structuredContent.bylaw_documents.length).toBeGreaterThan(0);
    await c.close();
  });
});
