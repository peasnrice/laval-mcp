// Splitting a long PDF in the crawl, with per-page offsets from the extractor (#page=N anchors).
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import { SECTION_SOURCE, Store } from "../src/store";
import { normalizeText } from "../src/text";
import { FakeSite, makeEnv } from "./helpers";

const CDU = "/private/tmp/claude-501/-Users-andy-Projects-laval-MCP/cd3080ae-f2de-4e49-88ab-24452522b35a/scratchpad/cdu/cdu-1.txt";
const PDF_NAME = "code-test-long.pdf";
const PDF_URL = `https://www.laval.ca/wp-content/uploads/2026/06/${PDF_NAME}`;

/** Long text for the mocked extractor, and page start offsets in it. */
const LONG = { text: "", pages: [] as number[] };

vi.mock("../src/extract", async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    pdfExtract: vi.fn(async (ai: any, body: ArrayBuffer, name?: string) => (name === PDF_NAME ? { text: LONG.text, pages: LONG.pages } : real.pdfExtract(ai, body, name))),
  };
});

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => {
  expect(noDirectFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

function synthetic() {
  const parts: string[] = [];
  const pages: number[] = [];
  let len = 0;
  const add = (s: string, newPage = false) => {
    if (newPage) pages.push(len);
    parts.push(s);
    len += s.length + 2;
  };
  for (let t = 1; t <= 3; t++) {
    add(`TITRE ${t} TITRE ${t}`, true);
    for (let c = 1; c <= 3; c++) {
      // One page per titre: its three chapitres share a first page.
      add(`CHAPITRE ${c} CHAPITRE NUMERO ${c}`);
      for (let p = 0; p < 30; p++) add(`t${t} c${c} p${p}. ${"Les normes de lotissement et de construction s'appliquent. ".repeat(40)}`);
    }
  }
  return { text: parts.join("\n\n"), pages };
}

function siteWithPdf() {
  const site = new FakeSite();
  site.wp["press-release"].push({
    id: 777777,
    link: "https://www.laval.ca/organisation-municipale/salle-presse/communiques-presse/code-test/",
    title: { rendered: "Nouveau code" },
    date: "2026-11-12T10:00:00",
    modified: "2026-11-12T10:00:00",
    content: { rendered: `<p>Le nouveau code est en vigueur. Consultez le <a href="${PDF_URL}">règlement complet (PDF)</a> pour tous les détails.</p>` },
  });
  return site;
}

async function crawl(env: any, site: FakeSite) {
  for (let i = 0; i < 10; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500 });
    expect(r.errors).toEqual([]);
    if (!r.pending_left) break;
  }
}

describe("long PDF split with page numbers", () => {
  it("section URLs are the PDF URL + #page=N, and page=N&section=… uses a literal &", async () => {
    Object.assign(LONG, synthetic());
    const { env } = makeEnv();
    const site = siteWithPdf();
    await crawl(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PDF_URL))!;
    expect(parent.status).toBe("indexed");
    const secs = (env.DB as any).raw.prepare("SELECT id, url, title, status FROM documents WHERE parent_id = ? AND source = ?").all(parent.id, SECTION_SOURCE) as any[];
    expect(secs.length).toBeGreaterThan(3);
    for (const s of secs) {
      expect(s.status).toBe("indexed");
      expect(s.url).toMatch(new RegExp(`^${PDF_URL.replace(/[.]/g, "\\.")}#page=\\d+(&section=[a-z0-9-]+)?$`));
      expect(s.url).not.toContain("&amp;");
    }
    expect(secs.some((s) => s.url.includes("&section="))).toBe(true);
    expect(new Set(secs.map((s) => s.url)).size).toBe(secs.length);
    // The PDF was fetched once; sections never.
    expect(site.log.filter((u) => u.startsWith(PDF_URL)).length).toBe(1);
    // The parent's table of contents mentions page numbers.
    expect(await store.getText(parent.id)).toMatch(/\(p\. \d+\)/);
  });

  it.skipIf(!existsSync(CDU))("the real Code de l'urbanisme: Titre 7 Chapitre 5 at the right page", async () => {
    const raw = normalizeText(readFileSync(CDU, "utf8"));
    // Fake pages every 2,236 chars (2.65M chars / 1,184 pages).
    const pages = Array.from({ length: Math.ceil(raw.length / 2236) }, (_, i) => i * 2236);
    Object.assign(LONG, { text: raw, pages });
    const { env } = makeEnv();
    const site = siteWithPdf();
    await crawl(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PDF_URL))!;
    const t4 = (env.DB as any).raw.prepare("SELECT id, url, title FROM documents WHERE parent_id = ? AND title LIKE '%Titre 7, Chapitre 5 : T4 Urbain'").get(parent.id) as any;
    expect(t4).toBeDefined();
    // Offsets in the crawler's text are shifted by the title line ("<title>\n\n").
    const where = raw.indexOf("CHAPITRE 5 T4 URBAIN\n", raw.indexOf("TITRE 7 TYPES DE MILIEUX\n", 100_000));
    const page = Math.floor(where / 2236) + 1;
    const got = Number(/#page=(\d+)/.exec(t4.url)![1]);
    expect(Math.abs(got - page)).toBeLessThanOrEqual(1);
  }, 120_000);
});
