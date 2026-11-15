// Independent tests for splitting long documents into sections (plan: split-long-documents.md).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { SECTION_SOURCE, Store } from "../src/store";
import { chunkText, needsSplit, normalizeText, splitSections } from "../src/text";
import { FakeSite, makeEnv } from "./helpers";

const CDU = "/private/tmp/claude-501/-Users-andy-Projects-laval-MCP/cd3080ae-f2de-4e49-88ab-24452522b35a/scratchpad/cdu/cdu-1.txt";
const hasCdu = existsSync(CDU);

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => {
  noDirectFetch.mockClear();
  vi.stubGlobal("fetch", noDirectFetch);
});
afterEach(() => {
  expect(noDirectFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const TOC_RE = /(?:\.\s?){4,}\s*\d{1,4}\s*$/;
const para = (seed: string, n: number) => Array.from({ length: n }, (_, i) => `${seed} paragraphe ${i}. ` + "Les marges de recul et la hauteur des bâtiments sont prescrites. ".repeat(18)).join("\n\n");

// ---------- needsSplit ----------

describe("needsSplit thresholds", () => {
  it("is false for a short document and for one just under both limits", () => {
    expect(needsSplit("Titre\n\nUn court texte.")).toBe(false);
    const t = para("A", 300); // ~360k chars, < 400 chunks
    expect(chunkText(t).length).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
    expect(needsSplit(t)).toBe(false);
  });
  it("is true past maxChunksPerDoc chunks even when under maxTextBytes", () => {
    const t = para("B", 520); // ~620k chars
    expect(new TextEncoder().encode(t).length).toBeLessThan(DEFAULTS.maxTextBytes);
    expect(chunkText(t).length).toBeGreaterThan(DEFAULTS.maxChunksPerDoc);
    expect(needsSplit(t)).toBe(true);
  });
  it("is true past maxTextBytes (UTF-8 bytes, not characters) even with few chunks", () => {
    // "€" is 1 UTF-16 unit but 3 UTF-8 bytes: ~546k chars ≈ 1.58 MB in ~390 chunks.
    const p = ("€".repeat(19) + " ").repeat(70).trim();
    const t = Array.from({ length: 390 }, () => p).join("\n\n");
    expect(t.length).toBeLessThan(DEFAULTS.maxTextBytes);
    expect(new TextEncoder().encode(t).length).toBeGreaterThan(DEFAULTS.maxTextBytes);
    expect(chunkText(t).length).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
    expect(needsSplit(t)).toBe(true);
  });
});

// ---------- splitSections on synthetic text ----------

function synthetic() {
  const toc = [
    "Table des matières",
    "TITRE 1 DISPOSITIONS GÉNÉRALES ........................................ 3",
    "CHAPITRE 1 INTRODUCTION ............................................... 4",
    "TITRE 2 TYPES DE MILIEUX .............................................. 9",
    "CHAPITRE 1 T3 BANLIEUE ................................................ 10",
    "CHAPITRE 2 T4 URBAIN .................................................. 50",
  ].join("\n");
  return [
    "REGLEMENT TEST",
    toc,
    "TITRE 1 DISPOSITIONS GÉNÉRALES",
    "CHAPITRE 1 INTRODUCTION",
    para("intro", 30),
    "CHAPITRE 2 MINUSCULE",
    "Court.", // tiny: merges into the next one
    "CHAPITRE 3 DÉFINITIONS",
    para("def", 30),
    "TITRE 2 TYPES DE MILIEUX",
    "CHAPITRE 1 T3 BANLIEUE",
    para("t3", 30),
    "CHAPITRE 2 T4 URBAIN",
    para("t4", 30),
  ].join("\n\n");
}

describe("splitSections (synthetic)", () => {
  it("splits by TITRE/CHAPITRE with breadcrumbs, ignores TOC lines, merges tiny sections", () => {
    const text = synthetic();
    const s = splitSections(text, undefined, { maxChars: 40_000 });
    const titles = s.map((x) => x.title);
    expect(titles).toContain("Titre 2, Chapitre 2 : T4 Urbain");
    expect(titles.some((t) => /Chapitre 2 : Minuscule/.test(t))).toBe(false); // merged
    // Merged into the next one: its text is at the start of Chapitre 3.
    const ch3 = s.find((x) => x.title.startsWith("Titre 1, Chapitre 3"))!;
    expect(ch3).toBeDefined();
    // No section starts at a TOC line.
    for (const x of s) expect(TOC_RE.test(x.text.split("\n")[0])).toBe(false);
    // The T4 section starts at the body heading, not at the TOC entry.
    const t4 = s.find((x) => x.title === "Titre 2, Chapitre 2 : T4 Urbain")!;
    expect(t4.text.startsWith("CHAPITRE 2 T4 URBAIN")).toBe(true);
    expect(t4.text).toContain("t4 paragraphe 29");
    // Covers all the text, in order.
    for (let i = 1; i < s.length; i++) expect(s[i].start).toBeGreaterThan(s[i - 1].start);
    expect(new Set(s.map((x) => x.anchor)).size).toBe(s.length);
    for (const x of s) expect(x.anchor).toMatch(/^section-/);
  });

  it("re-splits an oversized chapter by SECTION, then by size", () => {
    const big = [
      "TITRE 8 TERRITOIRES",
      "CHAPITRE 1 PIIA",
      "SECTION 1 Dispositions",
      para("s1", 40),
      "SECTION 2 Critères",
      para("s2", 200), // ~240k > maxChars: falls back to size
    ].join("\n\n");
    const s = splitSections(big, undefined, { maxChars: 60_000 });
    for (const x of s) expect(x.text.length).toBeLessThanOrEqual(60_000);
    expect(s.some((x) => x.title.includes("Section 1"))).toBe(true);
    const parts = s.filter((x) => x.title.includes("Section 2"));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0].title).toMatch(/partie 1\/\d+/);
    expect(new Set(s.map((x) => x.anchor)).size).toBe(s.length);
  });

  it("falls back to fixed-size parts cut at paragraph boundaries when there are no headings", () => {
    const t = para("x", 600);
    const s = splitSections(t);
    expect(s.length).toBeGreaterThan(1);
    for (const x of s) {
      expect(x.text.length).toBeLessThanOrEqual(DEFAULTS.sectionChars);
      expect(needsSplit(x.text)).toBe(false);
      expect(x.text.startsWith("x paragraphe")).toBe(true); // paragraph boundary
    }
  });

  it("uses #page=N anchors with pages, and page=N&section=… (literal &) when two start on one page", () => {
    const text = synthetic();
    // Every section on page 1 except a couple: forces duplicates.
    const pages = [0, text.indexOf("TITRE 2 TYPES DE MILIEUX\n\nCHAPITRE 1")];
    const s = splitSections(text, pages, { maxChars: 40_000 });
    expect(s[0].anchor).toMatch(/^page=\d+$/);
    const withSection = s.filter((x) => x.anchor.includes("&section="));
    expect(withSection.length).toBeGreaterThan(0);
    for (const x of s) {
      expect(x.anchor).not.toContain("&amp;");
      expect(x.page).not.toBeNull();
    }
    expect(new Set(s.map((x) => x.anchor)).size).toBe(s.length);
  });
});

// ---------- splitSections on the real Code de l'urbanisme ----------

describe.skipIf(!hasCdu)("splitSections on cdu-1.txt (real Code de l'urbanisme)", () => {
  const raw = hasCdu ? readFileSync(CDU, "utf8") : "";
  // As the crawler sees it: title + normalised extracted text.
  const variants = { raw, crawler: `Code de l'urbanisme\n\n${normalizeText(raw)}` };
  for (const [name, text] of Object.entries(variants)) {
    it(`[${name}] sections fit the limits, are not TOC lines, merge tiny ones, have unique anchors`, () => {
      expect(needsSplit(text)).toBe(true);
      const s = splitSections(text);
      expect(s.length).toBeGreaterThanOrEqual(89); // at least the 89 body chapters' worth
      for (const x of s) {
        expect(x.text.length).toBeLessThanOrEqual(DEFAULTS.sectionChars);
        expect(new TextEncoder().encode(x.text).length).toBeLessThanOrEqual(DEFAULTS.maxTextBytes);
        expect(chunkText(x.text).length).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
        expect(x.text.trim().length).toBeGreaterThanOrEqual(DEFAULTS.minSectionChars);
        expect(TOC_RE.test(x.text.split("\n")[0])).toBe(false);
      }
      expect(new Set(s.map((x) => x.anchor)).size).toBe(s.length);
      // The TOC (first ~600 lines) is inside one preamble section, not many.
      const tocEnd = text.indexOf("TITRE 1 INTENTIONS DU RÈGLEMENT\n", text.indexOf("TITRE 10 ADMINISTRATION"));
      expect(s.filter((x) => x.start < tocEnd).length).toBe(1);
      // Nothing lost: every section's text appears in order and they cover the body.
      const covered = s.reduce((n, x) => n + x.text.length, 0);
      expect(covered).toBeGreaterThan(text.replace(/\s+$/g, "").length * 0.98);
    });

    it(`[${name}] Titre 7 Chapitre 5 "T4 Urbain" is its own section`, () => {
      const s = splitSections(text);
      const t4 = s.filter((x) => x.title.startsWith("Titre 7, Chapitre 5"));
      expect(t4.length).toBeGreaterThanOrEqual(1);
      expect(t4[0].title).toBe("Titre 7, Chapitre 5 : T4 Urbain");
      expect(t4[0].text.startsWith("CHAPITRE 5 T4 URBAIN")).toBe(true);
      expect(t4[0].text).toContain("De la catégorie « T4 Urbain », le type de milieux T4.1");
      expect(t4[0].text).not.toContain("CHAPITRE 6");
      // Titre 8 Chapitre 1 (PIIA, ~411k) had to be re-split.
      expect(s.filter((x) => x.title.startsWith("Titre 8, Chapitre 1")).length).toBeGreaterThan(1);
    });
  }
});

// ---------- in the crawl ----------

const PAGE_URL = "https://www.laval.ca/code-test/";
/** A WordPress page long enough to be split: 2 titres × 3 chapitres of ~110k chars. */
function longPageHtml(chapters = 3, tag = "v1") {
  const out: string[] = [];
  for (const t of [1, 2]) {
    out.push(`<h2>TITRE ${t} TITRE NUMERO ${t}</h2>`);
    for (let c = 1; c <= chapters; c++) {
      const name = t === 2 && c === 2 ? "T4 URBAIN" : `CHAPITRE NOMME ${c}`;
      out.push(`<h3>CHAPITRE ${c} ${name}</h3>`);
      const body = t === 2 && c === 2 ? "La marge de recul avant minimale en T4 urbain est de 3 m. " : "";
      for (let p = 0; p < 75; p++) out.push(`<p>${body}${tag} titre ${t} chapitre ${c} paragraphe ${p}. ${"Texte réglementaire sur les usages et les bâtiments. ".repeat(27)}</p>`);
    }
  }
  return out.join("\n");
}

function siteWithLongPage(html = longPageHtml(), link = PAGE_URL) {
  const site = new FakeSite();
  site.wp["pages"].push({
    id: 9500,
    link,
    title: { rendered: "Code test" },
    date: "2026-10-01T10:00:00",
    modified: "2026-10-01T10:00:00",
    content: { rendered: html },
  });
  return site;
}

async function crawlUntilDone(env: any, site: FakeSite, extra: object = {}) {
  const reports = [];
  for (let i = 0; i < 10; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100, ...extra });
    reports.push(r);
    if (!r.pending_left) break;
  }
  return reports;
}

const sectionsOf = (env: any, parentId: string) =>
  (env.DB as any).raw.prepare("SELECT id, url, title, status, summary, chunk_count, source, kind, lang, published_on FROM documents WHERE parent_id = ? AND source = ? ORDER BY url").all(parentId, SECTION_SOURCE) as any[];

describe("splitting in the crawl", () => {
  it("indexes the parent as a table of contents and queues sections with staged text (no fetches for sections)", async () => {
    const { env } = makeEnv();
    const site = siteWithLongPage();
    const first = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500 });
    expect(first.errors).toEqual([]);
    expect(first.sections_queued).toBeGreaterThan(1);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    expect(parent.status).toBe("indexed");
    const secs = sectionsOf(env, parent.id);
    expect(secs.length).toBe(first.sections_queued);
    for (const s of secs) {
      expect(s.status).toBe("pending");
      expect(s.kind).toBe(parent.kind);
      expect(s.lang).toBe(parent.lang);
      expect(s.published_on).toBe(parent.published_on);
      expect(s.url.startsWith(`${PAGE_URL}#`)).toBe(true);
      expect(s.title.startsWith("Code test — ")).toBe(true);
      expect((await store.stagedText(s.id))!.length).toBeGreaterThan(1000);
    }
    expect(new Set(secs.map((s) => s.url)).size).toBe(secs.length);
    expect(secs.some((s) => s.title === "Code test — Titre 2, Chapitre 2 : T4 Urbain")).toBe(true);
    // Parent text: a short table of contents listing every section id.
    const ptext = (await store.getText(parent.id))!;
    expect(ptext.length).toBeLessThan(20_000);
    for (const s of secs) expect(ptext).toContain(s.id);

    // Later runs index the sections from staged text with no requests at all.
    site.requests = 0;
    site.log = [];
    const second = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500, indexOnly: true });
    expect(site.requests).toBe(0);
    expect(second.indexed).toBe(secs.length);
    for (const s of sectionsOf(env, parent.id)) {
      expect(s.status).toBe("indexed");
      expect(s.chunk_count).toBeGreaterThan(0);
    }
    // And a normal run never asks for a section URL.
    site.log = [];
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500 });
    expect(site.log.some((u) => u.includes("#"))).toBe(false);
  });

  it("finds the section with the breadcrumb, keeps sections out of list_updates and the changelog", async () => {
    const { env } = makeEnv();
    const site = siteWithLongPage();
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const secs = sectionsOf(env, parent.id);
    const ids = new Set(secs.map((s) => s.id));
    expect(secs.every((s) => s.status === "indexed")).toBe(true);

    // Breadcrumb in each chunk's FTS text.
    const t4 = secs.find((s) => s.title.endsWith("T4 Urbain"))!;
    const chunk = (env.DB as any).raw.prepare("SELECT text FROM chunks WHERE doc_id = ? AND seq = 5").get(t4.id) as any;
    expect(chunk.text).toContain("Titre 2, Chapitre 2 : T4 Urbain");

    const c = await connect(env, "modern");
    const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "T4 urbain marge de recul", response_format: "json" } });
    // The section is among the top hits (the parent's table of contents may rank first).
    expect(r.structuredContent.results.slice(0, 3).map((x: any) => x.id)).toContain(t4.id);

    const u: any = await c.callTool({ name: "laval_list_updates", arguments: { since: "2000-01-01", response_format: "json", limit: 50, kinds: [parent.kind] } });
    expect(u.structuredContent.results.some((x: any) => ids.has(x.id))).toBe(false);
    expect(u.structuredContent.results.some((x: any) => x.id === parent.id)).toBe(true);
    await c.close();

    const changes = await store.recentChanges({ since: "2000-01-01", limit: 1000 });
    expect(changes.some((x: any) => ids.has(x.doc_id ?? x.id) || String(x.url).includes("#"))).toBe(false);
    const res = await call(env, new Request("https://x.example/changes?since=2000-01-01&limit=500"));
    const body: any = await res.json();
    expect(body.changes.some((x: any) => String(x.url).includes("#"))).toBe(false);
  });

  for (const era of ["legacy", "modern"] as const) {
    it(`laval_get_document and laval://document/{id} work for the parent and a section (${era})`, async () => {
      const { env } = makeEnv();
      const site = siteWithLongPage();
      await crawlUntilDone(env, site);
      const store = new Store(env.DB);
      const parent = (await store.getDoc(PAGE_URL))!;
      const sec = sectionsOf(env, parent.id).find((s) => s.title.endsWith("T4 Urbain"))!;
      const c = await connect(env, era);
      const p: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: parent.id } });
      expect(p.isError).toBeFalsy();
      expect(textOf(p)).toContain(sec.id);
      const s: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: sec.id, max_chars: 2000 } });
      expect(s.isError).toBeFalsy();
      expect(textOf(s)).toContain("T4 Urbain");
      expect(textOf(s)).toContain(sec.url);
      const byUrl: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: sec.url, max_chars: 1000 } });
      expect(byUrl.isError).toBeFalsy();
      for (const id of [parent.id, sec.id]) {
        const rr: any = await c.readResource({ uri: `laval://document/${id}` });
        expect(rr.contents[0].text.length).toBeGreaterThan(100);
      }
      const rs: any = await c.readResource({ uri: `laval://document/${sec.id}` });
      expect(rs.contents[0].text).toContain("marge de recul");
      await c.close();
    });
  }

  it("re-indexing the parent with changed content replaces its sections and deletes old vectors", async () => {
    const { env, vectorize } = makeEnv();
    const site = siteWithLongPage(longPageHtml(3, "v1"));
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const before = sectionsOf(env, parent.id);
    expect(before.length).toBeGreaterThan(4);
    const vecIdsOf = (id: string) => [...vectorize.vecs.keys()].filter((k) => k.startsWith(`${id}-`));
    for (const s of before) expect(vecIdsOf(s.id).length).toBe(s.chunk_count);

    // New version: 2 chapitres per titre instead of 3, new text.
    const page = site.wp["pages"].find((p) => p.id === 9500)!;
    page.content = { rendered: longPageHtml(2, "v2") };
    page.modified = "2026-11-10T10:00:00";
    await crawlUntilDone(env, site);

    const after = (env.DB as any).raw.prepare("SELECT id, url, status, chunk_count FROM documents WHERE parent_id = ? AND source = ?").all(parent.id, SECTION_SOURCE) as any[];
    const live = after.filter((s) => s.status !== "gone");
    const gone = after.filter((s) => s.status === "gone");
    expect(gone.length).toBeGreaterThan(0);
    for (const g of gone) expect(vecIdsOf(g.id)).toEqual([]);
    for (const s of live) {
      expect(s.status).toBe("indexed");
      expect(vecIdsOf(s.id).length).toBe(s.chunk_count);
      const t = (await store.getText(s.id))!;
      expect(t).not.toContain("v1 titre");
    }
    // No orphan vectors anywhere.
    const chunks = ((env.DB as any).raw.prepare("SELECT COUNT(*) AS n FROM chunks").get() as any).n;
    expect(vectorize.vecs.size).toBe(chunks);
    // Parent TOC lists exactly the live sections.
    const ptext = (await store.getText(parent.id))!;
    for (const s of live) expect(ptext).toContain(s.id);
    for (const g of gone) expect(ptext).not.toContain(g.id);
  });

  it("a page that shrinks below the limit drops its old sections", async () => {
    const { env, vectorize } = makeEnv();
    const site = siteWithLongPage();
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const page = site.wp["pages"].find((p) => p.id === 9500)!;
    page.content = { rendered: "<p>Ce code a été abrogé et remplacé par un nouveau règlement. Voir le nouveau Code.</p>" };
    page.modified = "2026-11-11T10:00:00";
    await crawlUntilDone(env, site);
    const secs = sectionsOf(env, parent.id);
    expect(secs.every((s) => s.status === "gone")).toBe(true);
    const chunks = ((env.DB as any).raw.prepare("SELECT COUNT(*) AS n FROM chunks").get() as any).n;
    expect(vectorize.vecs.size).toBe(chunks);
  });
});

// ---------- sections must fit the chunk limit (spec §2: "Each section must fit within the per-document limits") ----------

/** ~700-char paragraphs: two never share a 1,400-char chunk, so 300k characters make ~430 chunks. */
const P = (i: number, n: number) => `<p>§${i}§ ` + "Le stationnement est interdit en tout temps sur cette voie. ".repeat(40).slice(0, n) + "</p>";
function chunkyHtml() {
  // Chapitre 1: exactly 400 chunks on its own (fits), so the section header added by the crawler makes 401.
  const out = ["<h2>TITRE 1 DISPOSITIONS</h2>", "<h3>CHAPITRE 1 PREMIER</h3>", P(0, 1330)];
  for (let i = 1; i < 400; i++) out.push(P(i, 700));
  // Chapitre 2: ~430k characters with no SECTION headings: split by size into ~300k parts of ~415 chunks.
  out.push("<h3>CHAPITRE 2 DEUXIEME</h3>");
  for (let i = 0; i < 600; i++) out.push(P(10000 + i, 712));
  return out.join("\n");
}

describe("sections fit maxChunksPerDoc", () => {
  it("splitSections: a size-split part never has more than maxChunksPerDoc chunks", () => {
    // BUG: src/text.ts:300-310 (bySize) cuts only at maxChars (300k); it never checks needsSplit, so
    // a part of short paragraphs has > 400 chunks, and indexOne (src/crawler.ts:513) slices the rest off.
    const para700 = Array.from({ length: 1200 }, (_, i) => `Article ${i}. ` + "Le stationnement est interdit en tout temps. ".repeat(16)).map((p) => p.slice(0, 720)).join("\n\n");
    expect(needsSplit(para700)).toBe(true);
    for (const x of splitSections(para700)) {
      expect(chunkText(x.text).length, x.title).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
      expect(needsSplit(x.text), x.title).toBe(false);
    }
  });

  it("in the crawl, every paragraph of every section is in some chunk (nothing silently dropped)", async () => {
    // BUG: besides bySize above, src/crawler.ts:548 prepends a header (title + "Section de / part of")
    // to a section that fit with exactly maxChunksPerDoc chunks; the extra chunk is cut at src/crawler.ts:513.
    const { env } = makeEnv();
    const site = siteWithLongPage(chunkyHtml());
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const secs = sectionsOf(env, parent.id);
    expect(secs.length).toBeGreaterThanOrEqual(3);
    for (const sec of secs) expect(sec.chunk_count, sec.title).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
    const chunks = ((env.DB as any).raw.prepare(`SELECT c.text FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE d.parent_id = ? AND d.source = ?`).all(parent.id, SECTION_SOURCE) as any[])
      .map((c) => c.text)
      .join("\n");
    const missing = [...Array.from({ length: 400 }, (_, i) => i), ...Array.from({ length: 600 }, (_, i) => 10000 + i)].filter((i) => !chunks.includes(`§${i}§`));
    expect(missing).toEqual([]);
  });
});

const REQ_URL = "https://www.laval.ca/reglements-permis/code-test/";
describe("re-queueing a long document indexed before splitting existed", () => {
  it("a 400+-chunk document under maxTextBytes, indexed truncated before deploy, gets split after /admin/requeue", async () => {
    // BUG: src/crawler.ts:503-507 — the hash of an uncapped (< maxTextBytes) text is the same
    // as before deploy, so the requeued document is "unchanged" and stays truncated at 400 chunks.
    const { env } = makeEnv();
    const html = longPageHtml();
    const site = siteWithLongPage(html, REQ_URL); // FakeSite serves page HTML under /reglements-permis/
    site.pageHtml = `<html><body><main class="main">${html}</main></body></html>`;
    // Before deploy: no splitting (simulated by lifting the chunk limit), indexed as one doc.
    const saved = DEFAULTS.maxChunksPerDoc;
    DEFAULTS.maxChunksPerDoc = 100_000;
    try {
      await crawlUntilDone(env, site);
    } finally {
      DEFAULTS.maxChunksPerDoc = saved;
    }
    const store = new Store(env.DB);
    const doc = (await store.getDoc(REQ_URL))!;
    expect(sectionsOf(env, doc.id).length).toBe(0);
    // Truncate as the old code did (first 400 chunks only).
    (env.DB as any).raw.prepare("UPDATE documents SET chunk_count = 400 WHERE id = ?").run(doc.id);
    (env.DB as any).raw.prepare("DELETE FROM chunks WHERE doc_id = ? AND seq >= 400").run(doc.id);
    const res = await call(env, new Request(`https://x.example/admin/requeue?id=${doc.id}`, { method: "POST", headers: { Authorization: "Bearer secret" } }));
    expect(res.status).toBe(200);
    // The re-fetch must give the same text for this test to mean anything.
    site.wp["pages"] = site.wp["pages"].filter((p) => p.id !== 9500);
    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(site.log).toEqual([REQ_URL]); // re-fetched once…
    expect(reports[0].errors).toEqual([]);
    expect(reports[0].unchanged).toBe(0); // …and must not be "unchanged" (it is: same hash as before deploy)
    expect(sectionsOf(env, doc.id).length).toBeGreaterThan(1);
  });
});

describe("unpdf size guard", () => {
  it("a PDF over 8 MB whose toMarkdown fails is marked failed, the run doesn't crash, the lock is released", async () => {
    const { env } = makeEnv(); // fakeAI.toMarkdown returns an error → unpdf path
    const site = new FakeSite();
    const big = Buffer.alloc(DEFAULTS.unpdfMaxBytes + 1024, 0x20);
    big.write("%PDF-1.7\n", 0);
    site.pdf = big;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    err.mockRestore();
    expect(r.failed).toBeGreaterThan(0);
    expect(r.errors.some((e) => /too large for in-Worker extraction/.test(e))).toBe(true);
    const store = new Store(env.DB);
    const failed = (env.DB as any).raw.prepare("SELECT status, error, attempts FROM documents WHERE error LIKE '%in-Worker extraction%'").all() as any[];
    expect(failed.length).toBeGreaterThan(0);
    for (const f of failed) expect(f.attempts).toBe(1);
    expect(await store.acquireLock("crawl", 60_000)).toBe(true);
  });
});

describe("POST /admin/requeue", () => {
  it("needs ADMIN_TOKEN, requeues by id or url, 404 for unknown", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const doc = (await store.getDoc(site.wp["pages"][0].link))!;
    expect(doc.status).toBe("indexed");
    const req = (q: string, auth?: string, method = "POST") =>
      call(env, new Request(`https://x.example/admin/requeue?${q}`, { method, headers: auth ? { Authorization: auth } : {} }));
    expect((await req(`id=${doc.id}`)).status).toBe(401);
    expect((await req(`id=${doc.id}`, "Bearer wrong")).status).toBe(401);
    expect((await req(`id=${doc.id}`, "secret")).status).toBe(401);
    expect((await store.getDoc(doc.id))!.status).toBe("indexed");
    expect((await req(`id=${doc.id}`, "Bearer secret", "GET")).status).toBe(405);
    const ok = await req(`id=${doc.id}`, "Bearer secret");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, id: doc.id, previous_status: "indexed" });
    expect((await store.getDoc(doc.id))!.status).toBe("pending");
    expect((await req(`url=${encodeURIComponent(doc.url)}`, "Bearer secret")).status).toBe(200);
    expect((await req("id=ffffffffffffffff", "Bearer secret")).status).toBe(404);
    expect((await req("", "Bearer secret")).status).toBe(400);
    // Without a configured token nothing is authorised.
    const { env: noTok } = makeEnv({ ADMIN_TOKEN: "" } as any);
    const r = await call(noTok, new Request(`https://x.example/admin/requeue?id=${doc.id}`, { method: "POST", headers: { Authorization: "Bearer " } }));
    expect(r.status).toBe(401);
  });
});

// ---------- helpers ----------

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const call = (env: any, req: Request) => worker.fetch(req, env, ctx);
const textOf = (r: any) => r.content.map((c: any) => c.text ?? "").join("\n");

async function connect(env: any, era: "legacy" | "modern") {
  const client = new Client({ name: "t", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL("https://split.example/mcp"), { fetch: ((i: any, init?: any) => call(env, new Request(i, init))) as any }));
  return client;
}
