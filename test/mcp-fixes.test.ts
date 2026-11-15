// Independent verification of the completion and error-leak fixes (src/mcp.ts, src/store.ts).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { makeEnv } from "./helpers";

const ORIGIN = "https://fixes.example.workers.dev";
const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
let env: any;
let broken: any;
const LEAK = /SQLITE|D1_ERROR|CORRUPT|secret-internal|\/srv/;

function seed(e: any, id: string, url: string, title: string, status = "indexed", date = "2026-11-01") {
  e.DB.raw
    .prepare(
      `INSERT INTO documents (id, url, source, kind, title, published_on, date_precision, first_seen, last_seen, status, text_length, chunk_count)
       VALUES (?, ?, 'wp:press-release', 'news_release', ?, ?, 'day', '2026-11-01', '2026-11-01', ?, 1, 0)`,
    )
    .run(id, url, title, date, status);
  e.DB.raw.prepare("INSERT INTO document_text (doc_id, text) VALUES (?, ?)").run(id, "texte");
}

const CAFE_ID = "1111000000000001";
const BED_ID = "1111000000000002";
const FACE_ID = "1111000000000003";
const ABC_ID = "abc0000000000001";
const PENDING_ID = "abc0000000000099";
const IDX_ID = "0123456789abcdef";

beforeAll(() => {
  vi.stubGlobal("fetch", async (input: unknown) => {
    throw new Error(`direct fetch attempted: ${String(input)}`);
  });
  env = makeEnv().env;
  seed(env, CAFE_ID, "https://www.laval.ca/x/un-lieu/", "Le Café des aînés ouvre", "indexed");
  // "cafe" without accent in the title so LIKE matches
  seed(env, "1111000000000004", "https://www.laval.ca/x/cafe-rencontre/", "Cafe rencontre", "indexed");
  seed(env, BED_ID, "https://www.laval.ca/x/lits/", "Flower bed program", "indexed");
  seed(env, FACE_ID, "https://www.laval.ca/x/visage/", "Face to face consultation", "indexed");
  seed(env, ABC_ID, "https://www.laval.ca/x/abc/", "Document ABC", "indexed");
  seed(env, PENDING_ID, "https://www.laval.ca/x/pending/", "Pending abc", "pending");
  seed(env, IDX_ID, "https://www.laval.ca/x/idx/", "Indexed target", "indexed");
  // 30 docs whose title contains "dead" and id starts with "dead" (overlap + cap)
  for (let i = 0; i < 30; i++) seed(env, "dead" + i.toString(16).padStart(12, "0"), `https://www.laval.ca/x/dead-${i}/`, `dead end ${i}`);

  broken = makeEnv().env;
  broken.DB.prepare = () => {
    throw new Error("D1_ERROR: SQLITE_CORRUPT secret-internal-detail at /srv/db");
  };
});
afterAll(() => vi.unstubAllGlobals());
afterEach(() => vi.restoreAllMocks());

async function connect(e: any, era: "legacy" | "modern") {
  const client = new Client({ name: "fixes", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } });
  const f = (input: any, init?: any) => worker.fetch(new Request(input, init), e, ctx);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: f as any }));
  return client;
}
const err = (p: Promise<unknown>) => p.then(() => null, (e: any) => e);
const completeId = (c: Client, value: string) =>
  c.complete({ ref: { type: "ref/resource", uri: "laval://document/{id}" }, argument: { name: "id", value } }).then((r: any) => r.completion.values as string[]);
const completeExplain = (c: Client, value: string) =>
  c.complete({ ref: { type: "ref/prompt", name: "laval_explain_document" }, argument: { name: "id_or_url", value } }).then((r: any) => r.completion.values as string[]);

for (const era of ["legacy", "modern"] as const) {
  describe(`fixes: id completion (${era})`, () => {
    it("non-hex values return no ids", async () => {
      const c = await connect(env, era);
      for (const v of ["zzz", "12g", "ab-c", "abc ", " ", "ABC!", "abcz"]) expect(await completeId(c, v), v).toEqual([]);
      await c.close();
    });
    it("uppercase hex matches lowercase ids", async () => {
      const c = await connect(env, era);
      expect(await completeId(c, "ABC")).toContain(ABC_ID);
      expect(await completeId(c, "0123456789ABCDEF")).toEqual([IDX_ID]);
      await c.close();
    });
    it("never returns non-indexed ids", async () => {
      const c = await connect(env, era);
      const v = await completeId(c, "abc");
      expect(v).toContain(ABC_ID);
      expect(v).not.toContain(PENDING_ID);
      expect(await completeId(c, PENDING_ID)).toEqual([]);
      await c.close();
    });
  });

  describe(`fixes: explain_document completion (${era})`, () => {
    it("exact indexed 16-hex id returns that id", async () => {
      const c = await connect(env, era);
      expect(await completeExplain(c, IDX_ID)).toEqual([IDX_ID]);
      expect(await completeExplain(c, IDX_ID.toUpperCase())).toEqual([IDX_ID]);
      await c.close();
    });
    it("a-f words find documents by title", async () => {
      const c = await connect(env, era);
      expect(await completeExplain(c, "cafe")).toContain("https://www.laval.ca/x/cafe-rencontre/");
      expect(await completeExplain(c, "bed")).toContain("https://www.laval.ca/x/lits/");
      expect(await completeExplain(c, "face")).toContain("https://www.laval.ca/x/visage/");
      expect(await completeExplain(c, "FACE")).toContain("https://www.laval.ca/x/visage/");
      await c.close();
    });
    it("non-hex text returns title/URL matches", async () => {
      const c = await connect(env, era);
      expect(await completeExplain(c, "Indexed target")).toEqual(["https://www.laval.ca/x/idx/"]);
      expect(await completeExplain(c, "x/abc/")).toEqual(["https://www.laval.ca/x/abc/"]);
      await c.close();
    });
    it("all-hex values include id-prefix matches too", async () => {
      const c = await connect(env, era);
      const v = await completeExplain(c, "abc");
      expect(v).toContain(ABC_ID); // id-prefix match
      expect(v).toContain("https://www.laval.ca/x/abc/"); // title match
      expect(v).not.toContain(PENDING_ID);
      expect(v).not.toContain("https://www.laval.ca/x/pending/");
      expect(await completeExplain(c, "0123")).toContain(IDX_ID);
      await c.close();
    });
    it("no duplicates, at most 20 values", async () => {
      const c = await connect(env, era);
      for (const q of ["dead", "x/", "abc", "1111"]) {
        const v = await completeExplain(c, q);
        expect(v.length, q).toBeLessThanOrEqual(20);
        expect(new Set(v).size, q).toBe(v.length);
      }
      expect((await completeExplain(c, "dead")).length).toBe(20);
      await c.close();
    });
    it("well-formed 16-hex id that is not indexed returns nothing (no error)", async () => {
      const c = await connect(env, era);
      expect(await completeExplain(c, "ffffffffffffffff")).toEqual([]);
      expect(await completeExplain(c, PENDING_ID)).toEqual([]);
      await c.close();
    });
  });

  describe(`fixes: no internal error leaks (${era})`, () => {
    it("resource reads and explain prompt give generic -32603 when the DB throws", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = await connect(broken, era);
      for (const [label, p] of [
        ["about", () => c.readResource({ uri: "laval://about" })],
        ["recent", () => c.readResource({ uri: "laval://updates/recent" })],
        ["document", () => c.readResource({ uri: `laval://document/${IDX_ID}` })],
        ["explain", () => c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: IDX_ID } })],
      ] as const) {
        const e: any = await err(p());
        expect(e, label).toBeTruthy();
        expect(e.code, label).toBe(-32603);
        expect(`${e.message} ${JSON.stringify(e.data ?? "")}`, label).not.toMatch(LEAK);
        expect(e.message, label).toContain("temporarily unavailable");
      }
      const logged = [...spy.mock.calls, ...log.mock.calls, ...warn.mock.calls].map((a) => a.map(String).join(" ")).join("\n");
      expect(logged).not.toMatch(LEAK);
      expect(spy.mock.calls.some((a) => a.includes("Error"))).toBe(true);
      await c.close();
    });

    it("completions return empty lists when the DB throws", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const c = await connect(broken, era);
      expect(await completeId(c, "a")).toEqual([]);
      expect(await completeExplain(c, "cafe")).toEqual([]);
      expect(await completeExplain(c, "neige")).toEqual([]);
      expect(await completeExplain(c, IDX_ID)).toEqual([]);
      await c.close();
    });

    it("intended -32602 errors stay intact (healthy and broken DB)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const c = await connect(env, era);
      for (const uri of ["laval://document/ffffffffffffffff", "laval://document/not-an-id", "laval://document/ABCDEF0123456789", "laval://nothing/here"]) {
        expect((await err(c.readResource({ uri })))?.code, uri).toBe(-32602);
      }
      const unk: any = await err(c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: "ffffffffffffffff" } }));
      expect(unk?.code).toBe(-32602);
      expect(unk.message).toContain("No indexed document");
      expect((await err(c.getPrompt({ name: "laval_explain_document", arguments: {} })))?.code).toBe(-32602);
      await c.close();
      // Errors that don't need the DB stay -32602 even when the DB is broken.
      const b = await connect(broken, era);
      expect((await err(b.readResource({ uri: "laval://document/not-an-id" })))?.code).toBe(-32602);
      expect((await err(b.readResource({ uri: "laval://nothing/here" })))?.code).toBe(-32602);
      expect((await err(b.getPrompt({ name: "laval_explain_document", arguments: {} })))?.code).toBe(-32602);
      await b.close();
    });

    it("explain prompt still works on a healthy DB", async () => {
      const c = await connect(env, era);
      const p: any = await c.getPrompt({ name: "laval_explain_document", arguments: { id_or_url: IDX_ID } });
      expect(p.messages.some((m: any) => m.content.type === "resource" && m.content.resource.uri === `laval://document/${IDX_ID}`)).toBe(true);
      await c.close();
    });
  });
}
