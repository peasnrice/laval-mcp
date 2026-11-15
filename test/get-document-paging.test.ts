// Independent tests (tester 2): laval_get_document paging uses cutAtParagraph; pages tile the text.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { FakeSite, makeEnv } from "./helpers";

const ORIGIN = "https://laval-mcp.example.workers.dev";
let env: any;
let id: string;

const TEXTS: Record<string, string> = {
  prose: Array.from({ length: 120 }, (_, i) => `Article ${i}. ${"Les marges de recul et la hauteur sont prescrites par zone. ".repeat(3 + (i % 9))}`).join("\n\n"),
  sentences: "Une phrase. ".repeat(4000),
  nospace: "x".repeat(12_345),
  dots: ". ".repeat(6000),
};

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: unknown) => {
    throw new Error(`direct fetch attempted: ${String(input)}`);
  });
  env = makeEnv().env;
  const site = new FakeSite();
  for (let i = 0; i < 5; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    if (!r.pending_left) break;
  }
  vi.unstubAllGlobals();
  id = ((env.DB as any).raw.prepare("SELECT id FROM documents WHERE status = 'indexed' LIMIT 1").get() as any).id;
});
afterEach(() => vi.unstubAllGlobals());

const call = (req: Request) => worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} } as any);
const workerFetch = (input: any, init?: any) => call(new Request(input, init));
async function connect() {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: workerFetch as any }));
  return client;
}
const strip = (s: string) => s.replace(/\s+/g, "");

describe("laval_get_document paging", () => {
  for (const [name, text] of Object.entries(TEXTS)) {
    it(`${name}: following next_offset reads the whole text once, each page ≤ max_chars`, async () => {
      (env.DB as any).raw.prepare("UPDATE document_text SET text = ? WHERE doc_id = ?").run(text, id);
      const c = await connect();
      const got: string[] = [];
      const offsets: number[] = [];
      let offset: number | null = 0;
      for (let n = 0; offset !== null; n++) {
        expect(n).toBeLessThan(200);
        const r: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: id, offset, max_chars: 1000, response_format: "json" } });
        expect(r.isError).toBeFalsy();
        const s = r.structuredContent;
        expect(s.total).toBe(text.length);
        expect(s.text.length).toBeLessThanOrEqual(1000);
        if (s.next_offset !== null) expect(s.next_offset).toBeGreaterThan(offset);
        got.push(s.text);
        offsets.push(offset);
        offset = s.next_offset;
      }
      await c.close();
      expect(strip(got.join(""))).toBe(strip(text));
      // Each page is exactly its window of the text (trimmed).
      offsets.forEach((o, i) => expect(got[i]).toBe(text.slice(o, offsets[i + 1] ?? text.length).trim()));
    });
  }
});
