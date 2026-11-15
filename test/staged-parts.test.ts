// Independent tests (tester 2): uncapped WordPress bodies staged in parts (staged_text_parts),
// and /admin/requeue on sections. Plan: split-long-documents.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { SECTION_SOURCE, Store, textParts, type Discovered } from "../src/store";
import { chunkText } from "../src/text";
import { FakeSite, fakeD1, makeEnv } from "./helpers";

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

const PART = 400_000;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const wellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// ---------- textParts (pure) ----------

describe("textParts", () => {
  const cases: [string, string][] = [
    ["empty", ""],
    ["one char", "x"],
    ["exactly 400k", "a".repeat(PART)],
    ["400k + 1", "a".repeat(PART + 1)],
    ["emoji straddling the 400k boundary", "a".repeat(PART - 1) + "😀" + "b".repeat(10)],
    ["emoji ending exactly at 400k", "a".repeat(PART - 2) + "😀" + "c"],
    ["all emoji, 3 parts", "😀".repeat(PART + 7)],
    ["emoji at 800k boundary", "a".repeat(2 * PART - 1) + "𝔸" + "z"],
  ];
  for (const [name, t] of cases) {
    it(`round-trips (${name}), each part ≤ 400k units and well-formed`, () => {
      const parts = textParts(t, PART);
      expect(parts.join("")).toBe(t);
      expect(parts.length).toBeGreaterThanOrEqual(1);
      for (const p of parts) {
        expect(p.length).toBeLessThanOrEqual(PART);
        expect(wellFormed(p)).toBe(true);
      }
      if (t.length) for (const p of parts) expect(p.length).toBeGreaterThan(0);
    });
  }
  it("exactly 400k is one part; 400k+1 is two", () => {
    expect(textParts("a".repeat(PART), PART).length).toBe(1);
    expect(textParts("a".repeat(PART + 1), PART).map((p) => p.length)).toEqual([PART, 1]);
  });
});

// ---------- Store: stage / read / unstage ----------

const doc = (id: string, staged: string | null, extra: Partial<Discovered> = {}): Discovered => ({
  id,
  url: `https://www.laval.ca/p/${id}/`,
  source: "wp:pages",
  kind: "page",
  title: `Doc ${id}`,
  source_modified: "m1",
  staged_text: staged,
  ...extra,
});
const partsOf = (db: any, id: string) => (db.raw.prepare("SELECT COUNT(*) AS n FROM staged_text_parts WHERE doc_id = ?").get(id) as any).n;
const stagedRows = (db: any, id: string) => (db.raw.prepare("SELECT COUNT(*) AS n FROM staged_text WHERE doc_id = ?").get(id) as any).n;
const allParts = (db: any) => (db.raw.prepare("SELECT COUNT(*) AS n FROM staged_text_parts").get() as any).n;

function storeWithBatchLog() {
  const db = fakeD1();
  const log: number[][] = [];
  const batch = db.batch.bind(db);
  (db as any).batch = async (stmts: any[]) => {
    log.push(stmts.map((s) => (s.args ?? []).reduce((n: number, a: unknown) => n + (typeof a === "string" ? bytes(a) : 0), 0)));
    return batch(stmts);
  };
  return { db, store: new Store(db), log };
}

describe("Store staging in parts", () => {
  const texts: [string, string][] = [
    ["ascii 1.3M", "Lorem ipsum dolor. ".repeat(70_000)],
    ["exactly 400k", "a".repeat(PART)],
    ["400k+1", "a".repeat(PART) + "Z"],
    ["emoji straddling 400k and 800k", "a".repeat(PART - 1) + "😀" + "b".repeat(PART - 2) + "🎉" + "tail"],
    ["3-byte chars 1M (€)", "€".repeat(1_000_000)],
  ];
  for (const [name, t] of texts) {
    it(`stagedText round-trips exactly (${name})`, async () => {
      const { db, store } = storeWithBatchLog();
      await store.upsertDiscovered([doc("a", t)]);
      expect(await store.stagedText("a")).toBe(t);
      expect(partsOf(db, "a")).toBe(Math.max(0, textParts(t, PART).length - 1));
      // Every stored row is a well-formed string and fits a D1 row (2,000,000 bytes).
      const rows = db.raw.prepare("SELECT text FROM staged_text_parts WHERE doc_id = 'a' UNION ALL SELECT text FROM staged_text WHERE doc_id = 'a'").all() as any[];
      for (const r of rows) {
        expect(wellFormed(r.text)).toBe(true);
        expect(bytes(r.text)).toBeLessThan(2_000_000);
      }
    });
  }

  it("an empty / null staged text stores nothing", async () => {
    const { db, store } = storeWithBatchLog();
    await store.upsertDiscovered([doc("e", ""), doc("n", null)]);
    expect(await store.stagedText("e")).toBeNull();
    expect(await store.stagedText("n")).toBeNull();
    expect(allParts(db)).toBe(0);
  });

  it("re-staging a shorter text (still pending) leaves no orphan parts", async () => {
    const { db, store } = storeWithBatchLog();
    await store.upsertDiscovered([doc("a", "x".repeat(3 * PART + 5))]);
    expect(partsOf(db, "a")).toBe(3);
    await store.upsertDiscovered([doc("a", "y".repeat(PART + 10), { source_modified: "m2" })]);
    expect(partsOf(db, "a")).toBe(1);
    expect(await store.stagedText("a")).toBe("y".repeat(PART + 10));
    await store.upsertDiscovered([doc("a", "short", { source_modified: "m3" })]);
    expect(partsOf(db, "a")).toBe(0);
    expect(await store.stagedText("a")).toBe("short");
  });

  it("the guard: nothing is staged (first row nor parts) for a document that is not pending", async () => {
    const { db, store } = storeWithBatchLog();
    await store.upsertDiscovered([doc("a", "first")]);
    const d = (await store.getDoc("a"))!;
    await store.saveIndexed(d, "first", ["first"], "h1", "run");
    // Same source_modified → stays indexed; a long body must not be staged.
    await store.upsertDiscovered([doc("a", "z".repeat(2 * PART + 1))]);
    expect((await store.getDoc("a"))!.status).toBe("indexed");
    expect(stagedRows(db, "a")).toBe(0);
    expect(partsOf(db, "a")).toBe(0);
  });

  it("multi-statement batches stay under maxJsonParamBytes; a single statement under D1's 2 MB", async () => {
    const { store, log } = storeWithBatchLog();
    const items = [doc("a", "Texte réglementaire. ".repeat(100_000)), doc("b", "€".repeat(900_000)), doc("c", "short"), doc("d", "😀".repeat(500_000))];
    await store.upsertDiscovered(items);
    for (const it of items) expect(await store.stagedText(it.id)).toBe(it.staged_text);
    for (const b of log) {
      const total = b.reduce((x, y) => x + y, 0);
      if (b.length > 1 && total > DEFAULTS.maxJsonParamBytes) {
        // allowed only if one statement alone already exceeds it (it then sits alone in its batch)
        throw new Error(`batch of ${b.length} statements, ${total} bytes > ${DEFAULTS.maxJsonParamBytes}`);
      }
      for (const n of b) expect(n).toBeLessThan(2_000_000);
    }
  });

  describe("every exit path clears staged_text and all parts", () => {
    const big = "w".repeat(2 * PART + 3);
    async function staged() {
      const { db, store } = storeWithBatchLog();
      await store.upsertDiscovered([doc("a", big)]);
      expect(partsOf(db, "a")).toBe(2);
      return { db, store, d: (await store.getDoc("a"))! };
    }
    it("saveIndexed", async () => {
      const { db, store, d } = await staged();
      await store.saveIndexed(d, "t", ["t"], "h", "run");
      expect([stagedRows(db, "a"), partsOf(db, "a")]).toEqual([0, 0]);
    });
    it("markUnchanged", async () => {
      const { db, store, d } = await staged();
      await store.markUnchanged(d);
      expect([stagedRows(db, "a"), partsOf(db, "a")]).toEqual([0, 0]);
    });
    for (const st of ["gone", "empty", "too_large"] as const) {
      it(`markDead(${st})`, async () => {
        const { db, store, d } = await staged();
        await store.markDead(d, st, "run");
        expect([stagedRows(db, "a"), partsOf(db, "a")]).toEqual([0, 0]);
      });
    }
    it("markFailed below max attempts keeps the staged text (it is retried from it)", async () => {
      const { store, d } = await staged();
      await store.markFailed(d, "boom", 3);
      expect(await store.stagedText("a")).toBe(big);
    });
    it("markFailed at max attempts ('error'): staged text and parts are kept (documented, not cleared)", async () => {
      // Observation, not a spec requirement: an 'error' document keeps its staged text (and parts)
      // until it is requeued or re-discovered. This test pins the current behaviour.
      const { db, store, d } = await staged();
      for (let i = 0; i < 3; i++) await store.markFailed(d, "boom", 3);
      expect((await store.getDoc("a"))!.status).toBe("error");
      expect(partsOf(db, "a")).toBe(2);
    });
  });
});

// ---------- end to end: a WordPress page over 1.5 MB ----------

const BIG_URL = "https://www.laval.ca/code-geant/";
function hugePageHtml() {
  const out: string[] = [];
  for (let t = 1; t <= 4; t++) {
    out.push(`<h2>TITRE ${t} TITRE NUMERO ${t}</h2>`);
    for (let c = 1; c <= 3; c++) {
      out.push(`<h3>CHAPITRE ${c} CHAPITRE NOMME ${t}-${c}</h3>`);
      // ~ 40 * 1.6k chars * 12 chapters... make it ~2M chars total; some 3-byte and astral chars too.
      for (let p = 0; p < 110; p++) out.push(`<p>marqueur-${t}-${c}-${p} début. ${"Règlement € sur les usages 😀 et les bâtiments. ".repeat(30)}fin-${t}-${c}-${p}</p>`);
    }
  }
  return out.join("\n");
}

async function crawlUntilDone(env: any, site: FakeSite, extra: object = {}) {
  const reports = [];
  for (let i = 0; i < 20; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500, ...extra });
    reports.push(r);
    if (!r.pending_left) break;
  }
  return reports;
}

describe("a WordPress page over 1.5 MB is staged whole and split into sections end to end", () => {
  it("staged in parts at discovery, then sections that fit; parent stores only its TOC; nothing left staged", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    const html = hugePageHtml();
    site.wp["pages"].push({ id: 9700, link: BIG_URL, title: { rendered: "Code géant" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: html } });
    const db = (env.DB as any).raw;
    const store = new Store(env.DB);

    // Discovery only.
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    const parent0 = (await store.getDoc(BIG_URL))!;
    const staged = (await store.stagedText(parent0.id))!;
    expect(bytes(staged)).toBeGreaterThan(DEFAULTS.maxTextBytes);
    expect(partsOf(env.DB, parent0.id)).toBeGreaterThan(0);
    expect(staged).toContain("fin-4-3-109"); // not capped: the very end is there

    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(site.log.filter((u) => u.startsWith(BIG_URL))).toEqual([]); // nothing fetched for it

    const parent = (await store.getDoc(BIG_URL))!;
    expect(parent.status).toBe("indexed");
    const ptext = (await store.getText(parent.id))!;
    expect(ptext).toMatch(/Table des matières/);
    expect(ptext).not.toContain("marqueur-1-1-5 ");
    expect(bytes(ptext)).toBeLessThan(100_000);

    const secs = db.prepare("SELECT id, status FROM documents WHERE parent_id = ? AND source = ?").all(parent.id, SECTION_SOURCE) as any[];
    expect(secs.length).toBeGreaterThan(4);
    let all = "";
    for (const s of secs) {
      expect(s.status).toBe("indexed");
      const t = (db.prepare("SELECT text FROM document_text WHERE doc_id = ?").get(s.id) as any).text as string;
      expect(bytes(t)).toBeLessThanOrEqual(DEFAULTS.maxTextBytes);
      expect(chunkText(t).length).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
      expect(t).not.toContain("texte tronqué");
      all += t;
    }
    // No content lost: every paragraph marker of every chapter is in some section.
    for (let t = 1; t <= 4; t++) for (let c = 1; c <= 3; c++) for (const p of [0, 54, 109]) {
      expect(all, `marqueur-${t}-${c}-${p}`).toContain(`marqueur-${t}-${c}-${p} `);
      expect(all, `fin-${t}-${c}-${p}`).toContain(`fin-${t}-${c}-${p}`);
    }
    expect(allParts(env.DB)).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM staged_text").get() as any).n).toBe(0);
  });
});

// ---------- /admin/requeue on sections ----------

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const requeue = (env: any, id: string) =>
  worker.fetch(new Request(`https://x.example/admin/requeue?id=${id}`, { method: "POST", headers: { Authorization: "Bearer secret" } }), env, ctx);
const PAGE_URL = "https://www.laval.ca/code-test-2/";
function longPageHtml() {
  const out: string[] = [];
  for (const t of [1, 2]) {
    out.push(`<h2>TITRE ${t} TITRE NUMERO ${t}</h2>`);
    for (let c = 1; c <= 3; c++) {
      out.push(`<h3>CHAPITRE ${c} CHAPITRE NOMME ${c}</h3>`);
      for (let p = 0; p < 75; p++) out.push(`<p>titre ${t} chapitre ${c} paragraphe ${p}. ${"Texte réglementaire sur les usages et les bâtiments. ".repeat(27)}</p>`);
    }
  }
  return out.join("\n");
}
async function splitSetup() {
  const made = makeEnv();
  const site = new FakeSite();
  site.wp["pages"].push({ id: 9501, link: PAGE_URL, title: { rendered: "Code test 2" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: longPageHtml() } });
  await crawlUntilDone(made.env, site);
  const store = new Store(made.env.DB);
  const parent = (await store.getDoc(PAGE_URL))!;
  const db = (made.env.DB as any).raw;
  const secs = db.prepare("SELECT id FROM documents WHERE parent_id = ? AND source = ? ORDER BY id").all(parent.id, SECTION_SOURCE) as any[];
  expect(secs.length).toBeGreaterThan(1);
  return { ...made, site, store, parent, db, secId: secs[0].id as string };
}
const flag = (db: any, id: string) => (db.prepare("SELECT force_reindex AS f FROM documents WHERE id = ?").get(id) as any).f;

describe("/admin/requeue on a section", () => {
  it("an indexed section is re-indexed from its stored text with no request, flag cleared", async () => {
    const { env, site, store, db, secId } = await splitSetup();
    const before = (await store.getText(secId))!;
    const res: any = await (await requeue(env, secId)).json();
    expect(res).toMatchObject({ ok: true, id: secId, note: expect.stringContaining("section") });
    expect((await store.getDoc(secId))!.status).toBe("pending");
    expect(await store.stagedText(secId)).toBe(before);
    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(site.log).toEqual([]);
    expect(reports[0].indexed).toBe(1);
    expect((await store.getDoc(secId))!.status).toBe("indexed");
    expect(flag(db, secId)).toBe(0);
    expect(await store.getText(secId)).toBe(before);
  });

  it("a never-indexed section in 'error' (staged text lost): the parent is requeued, and the section ends up indexed", async () => {
    const { env, site, store, db, parent, secId } = await splitSetup();
    // Simulate a section that failed for good before being indexed (e.g. 'section text missing' ×3).
    db.prepare("DELETE FROM document_text WHERE doc_id = ?").run(secId);
    db.prepare("DELETE FROM chunks WHERE doc_id = ?").run(secId);
    db.prepare("UPDATE documents SET status = 'error', attempts = 3, error = 'section text missing', chunk_count = 0, content_hash = NULL WHERE id = ?").run(secId);
    const res: any = await (await requeue(env, secId)).json();
    expect(res).toMatchObject({ ok: true, id: parent.id, section_id: secId });
    expect(flag(db, parent.id)).toBe(1);

    // Parent page is re-fetched (its REST text is no longer staged): serve the same body.
    site.pageHtml = `<html><body><main class="main">${longPageHtml()}</main></body></html>`;
    const get = site.get.bind(site);
    site.get = async (url: string) => (url === PAGE_URL ? { ...(await get("https://www.laval.ca/reglements-permis/x/")), url } : get(url));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    err.mockRestore();
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(flag(db, parent.id)).toBe(0);
    // BUG? The parent's re-split upserts the section with the same source_modified (hash unchanged),
    // so a section in 'error' is not put back to 'pending' and stageTexts' pending guard skips it.
    const s = (await store.getDoc(secId))!;
    expect(s.status).toBe("indexed");
  });

  it("a requeued section whose stored text is present never loops failing over several runs", async () => {
    const { env, site, store, secId } = await splitSetup();
    await requeue(env, secId);
    for (let i = 0; i < 3; i++) {
      const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100, indexOnly: true });
      expect(r.failed).toBe(0);
    }
    expect((await store.getDoc(secId))!.attempts).toBe(0);
  });

  it("realistic: a section that failed 3× on embeddings ('error', staged text still there) is indexed after /admin/requeue", async () => {
    const made = makeEnv();
    const { env, ai } = made;
    const site = new FakeSite();
    site.wp["pages"].push({ id: 9501, link: PAGE_URL, title: { rendered: "Code test 2" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: longPageHtml() } });
    const store = new Store(env.DB);
    const db = (env.DB as any).raw;
    // Index everything except the sections: embeddings fail for any text with "Section de / part of".
    const run = ai.run.bind(ai);
    let failSections = true;
    (ai as any).run = async (m: string, input: { text: string[] }) => {
      if (failSections && input.text.some((t) => t.includes("Section de / part of"))) throw new Error("AI down");
      return run(m, input);
    };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await crawlUntilDone(env, site);
    const parent = (await store.getDoc(PAGE_URL))!;
    const secs = db.prepare("SELECT id, status FROM documents WHERE parent_id = ? AND source = ?").all(parent.id, SECTION_SOURCE) as any[];
    expect(secs.length).toBeGreaterThan(1);
    expect(secs.every((s: any) => s.status === "error")).toBe(true);
    const secId = secs[0].id;
    expect(await store.stagedText(secId)).not.toBeNull(); // still staged

    failSections = false;
    const res: any = await (await requeue(env, secId)).json();
    expect(res.ok).toBe(true);
    site.pageHtml = `<html><body><main class="main">${longPageHtml()}</main></body></html>`;
    const get = site.get.bind(site);
    site.get = async (url: string) => (url === PAGE_URL ? { ...(await get("https://www.laval.ca/reglements-permis/x/")), url } : get(url));
    await crawlUntilDone(env, site, { indexOnly: true });
    err.mockRestore();
    // BUG: requeue takes the "parent" path (no document_text), the parent re-split leaves the
    // 'error' section as is (same source_modified), so it is never indexed.
    expect((await store.getDoc(secId))!.status).toBe("indexed");
  });

  it("unknown id → 404; no id → 400", async () => {
    const { env } = await splitSetup();
    expect((await requeue(env, "ffffffffffffffff")).status).toBe(404);
    const r = await worker.fetch(new Request("https://x.example/admin/requeue", { method: "POST", headers: { Authorization: "Bearer secret" } }), env, ctx);
    expect(r.status).toBe(400);
  });
});
