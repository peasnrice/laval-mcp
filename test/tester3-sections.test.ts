// Independent tests (tester 3): reviving sections in 'error', the three requeue paths, the
// /admin/requeue response, surrogate-safe cuts, and the capText warning. Plan: split-long-documents.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { SECTION_SOURCE, Store, textParts, type Discovered } from "../src/store";
import { cutAtParagraph, safeCut } from "../src/text";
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

const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ---------- 3. surrogate-safe cuts ----------

describe("safeCut / textParts / cutAtParagraph on emoji-only text", () => {
  const texts = ["😀", "😀😀", "😀😀😀😀😀", "a😀", "😀a", "😀".repeat(50), "a😀b😀c😀"];
  for (const t of texts) {
    for (const max of [1, 2, 3, 4, 5]) {
      it(`textParts(${JSON.stringify(t)}, ${max}) progresses and joins back exactly`, () => {
        const parts = textParts(t, max);
        expect(parts.join("")).toBe(t);
        for (const p of parts) expect(p.length).toBeGreaterThan(0);
        expect(parts.length).toBeLessThanOrEqual(t.length);
      });
      if (max >= 2) {
        it(`textParts(${JSON.stringify(t)}, ${max}): no part has a lone surrogate, none over max`, () => {
          for (const p of textParts(t, max)) {
            expect(lone.test(p), JSON.stringify(p)).toBe(false);
            expect(p.length).toBeLessThanOrEqual(max);
          }
        });
      }
      it(`cutAtParagraph(${JSON.stringify(t)}, ·, ${max}) always advances and keeps every character`, () => {
        let off = 0;
        let out = "";
        for (let n = 0; n < 1000; n++) {
          const r = cutAtParagraph(t, off, max);
          out += r.part;
          if (r.next === null) break;
          expect(r.next).toBeGreaterThan(off);
          off = r.next;
        }
        expect(out).toBe(t.replace(/\s/g, ""));
      });
    }
  }
  it("max = 1: textParts never yields a lone surrogate (strict reading of the brief)", () => {
    // Strict: a part should rather exceed max by one unit than hold half a pair.
    for (const p of textParts("😀😀😀", 1)) expect(lone.test(p), JSON.stringify(p)).toBe(false);
  });
  it("max = 1: cutAtParagraph never yields a lone surrogate (strict)", () => {
    const r = cutAtParagraph("😀😀😀", 0, 1);
    expect(lone.test(r.part), JSON.stringify(r.part)).toBe(false);
  });
  it("safeCut: from/end edge values", () => {
    const t = "😀😀";
    expect(safeCut(t, 0)).toBe(0);
    expect(safeCut(t, 1)).toBe(1); // would leave nothing after from=0
    expect(safeCut(t, 2)).toBe(2);
    expect(safeCut(t, 3)).toBe(2);
    expect(safeCut(t, 4)).toBe(4);
    expect(safeCut(t, 3, 2)).toBe(3); // nothing left after from=2 otherwise
    expect(safeCut(t, 5)).toBe(5); // past the end: untouched
  });
});

// ---------- 1a. upsertDiscovered: only sections in 'error' are revived ----------

const item = (id: string, source: string, extra: Partial<Discovered> = {}): Discovered => ({
  id,
  url: `https://www.laval.ca/p/${id}/`,
  source,
  kind: "page",
  title: `Doc ${id}`,
  source_modified: "h1",
  staged_text: source === SECTION_SOURCE ? `section ${id} text` : null,
  ...extra,
});
const row = (db: any, id: string) => db.raw.prepare("SELECT status, attempts, error, chunk_count FROM documents WHERE id = ?").get(id) as any;
const set = (db: any, id: string, status: string, attempts = 3, error: string | null = "boom") =>
  db.raw.prepare("UPDATE documents SET status = ?, attempts = ?, error = ? WHERE id = ?").run(status, attempts, error, id);
const stagedCount = (db: any, id: string) => (db.raw.prepare("SELECT COUNT(*) AS n FROM staged_text WHERE doc_id = ?").get(id) as any).n;

describe("upsertDiscovered and documents in 'error'", () => {
  for (const source of ["wp:pages", "wp:press-release", "attachment", "notices"]) {
    it(`a ${source} document in 'error', re-listed with the same source_modified, stays 'error' (as at HEAD)`, async () => {
      const db = fakeD1();
      const store = new Store(db);
      await store.upsertDiscovered([item("a", source, { staged_text: "texte" })]);
      set(db, "a", "error");
      db.raw.prepare("DELETE FROM staged_text WHERE doc_id = 'a'").run();
      const r = await store.upsertDiscovered([item("a", source, { staged_text: "texte" })]);
      expect(row(db, "a")).toMatchObject({ status: "error", attempts: 3, error: "boom" });
      expect(r).toEqual({ added: 0, requeued: 0 });
      expect(stagedCount(db, "a")).toBe(0);
    });
    it(`a ${source} document in 'error' with a new source_modified is re-queued (as at HEAD)`, async () => {
      const db = fakeD1();
      const store = new Store(db);
      await store.upsertDiscovered([item("a", source)]);
      set(db, "a", "error");
      await store.upsertDiscovered([item("a", source, { source_modified: "h2" })]);
      expect(row(db, "a")).toMatchObject({ status: "pending", attempts: 0 });
    });
  }

  it("a section in 'error' with the same hash: pending, attempts 0, error cleared, text re-staged, counted as requeued", async () => {
    const db = fakeD1();
    const store = new Store(db);
    await store.upsertDiscovered([item("s", SECTION_SOURCE, { parent_id: "p" })]);
    set(db, "s", "error", 3, "section text missing: re-index its parent document");
    db.raw.prepare("DELETE FROM staged_text WHERE doc_id = 's'").run();
    const r = await store.upsertDiscovered([item("s", SECTION_SOURCE, { parent_id: "p", staged_text: "new text" })]);
    expect(row(db, "s")).toEqual({ status: "pending", attempts: 0, error: null, chunk_count: 0 });
    expect(await store.stagedText("s")).toBe("new text");
    expect(r).toEqual({ added: 0, requeued: 1 });
  });

  for (const st of ["indexed", "empty", "too_large"]) {
    it(`a section '${st}' re-split with the same hash is left alone (status, attempts, error, nothing staged)`, async () => {
      const db = fakeD1();
      const store = new Store(db);
      await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
      db.raw.prepare("DELETE FROM staged_text WHERE doc_id = 's'").run();
      set(db, "s", st, 1, st === "indexed" ? null : "why");
      const r = await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
      expect(row(db, "s")).toMatchObject({ status: st, attempts: 1, error: st === "indexed" ? null : "why" });
      expect(stagedCount(db, "s")).toBe(0);
      expect(r.requeued).toBe(0);
    });
  }
  it("a pending section mid-retry keeps its attempts when re-split with the same hash", async () => {
    const db = fakeD1();
    const store = new Store(db);
    await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
    set(db, "s", "pending", 2, "AI down");
    await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
    expect(row(db, "s")).toMatchObject({ status: "pending", attempts: 2 });
  });
  it("a 'gone' section re-split with the same hash comes back (as at HEAD for any 'gone')", async () => {
    const db = fakeD1();
    const store = new Store(db);
    await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
    set(db, "s", "gone", 0, "no longer a section of its document");
    await store.upsertDiscovered([item("s", SECTION_SOURCE)]);
    expect(row(db, "s").status).toBe("pending");
  });
});

// ---------- 1b. Store.requeue: the three paths ----------

describe("Store.requeue on a section", () => {
  async function base() {
    const db = fakeD1();
    const store = new Store(db);
    await store.upsertDiscovered([item("p", "wp:pages", { staged_text: "parent text" })]);
    const p = (await store.getDoc("p"))!;
    await store.saveIndexed(p, "parent text", ["parent text"], "hp", "run");
    await store.upsertDiscovered([item("s", SECTION_SOURCE, { parent_id: "p", staged_text: "S".repeat(900_123) + "😀" })]);
    return { db, store };
  }
  const force = (db: any, id: string) => (db.raw.prepare("SELECT force_reindex AS f FROM documents WHERE id = ?").get(id) as any).f;

  it("path 1: staged text (in parts) still there → section requeued from it, parent untouched", async () => {
    const { db, store } = await base();
    set(db, "s", "error", 3, "AI down");
    const r = (await store.requeue("s"))!;
    expect(r.requeued_as).toBe("section_text");
    expect(r.status).toBe("error"); // the asked doc's previous status
    expect(row(db, "s")).toMatchObject({ status: "pending", attempts: 0, error: null });
    expect(force(db, "s")).toBe(1);
    expect(await store.stagedText("s")).toBe("S".repeat(900_123) + "😀");
    expect(row(db, "p").status).toBe("indexed");
    expect(force(db, "p")).toBe(0);
  });

  it("path 2: no staged text but document_text → staged from it (parts too), parent untouched", async () => {
    const { db, store } = await base();
    const s = (await store.getDoc("s"))!;
    const text = "T".repeat(1_000_001) + "é";
    await store.saveIndexed(s, text, ["t"], "hs", "run");
    expect(stagedCount(db, "s")).toBe(0);
    const r = (await store.requeue("s"))!;
    expect(r.requeued_as).toBe("section_text");
    expect(r.status).toBe("indexed");
    expect(await store.stagedText("s")).toBe(text);
    expect(row(db, "s").status).toBe("pending");
    expect(row(db, "p").status).toBe("indexed");
  });

  it("path 2 with leftover staged_text_parts but no first row: no stale parts appended", async () => {
    const { db, store } = await base();
    const s = (await store.getDoc("s"))!;
    await store.saveIndexed(s, "short stored text", ["t"], "hs", "run");
    db.raw.prepare("INSERT INTO staged_text_parts (doc_id, part, text) VALUES ('s', 1, 'STALE')").run();
    await store.requeue("s");
    expect(await store.stagedText("s")).toBe("short stored text");
  });

  it("path 3: neither → parent requeued (force_reindex), section left as is", async () => {
    const { db, store } = await base();
    db.raw.prepare("DELETE FROM staged_text WHERE doc_id = 's'").run();
    db.raw.prepare("DELETE FROM staged_text_parts WHERE doc_id = 's'").run();
    set(db, "s", "error", 3, "section text missing");
    const r = (await store.requeue("s"))!;
    expect(r).toMatchObject({ requeued_as: "parent", section_id: "s", status: "error" });
    expect(r.parent).toMatchObject({ id: "p", status: "indexed" });
    expect(row(db, "p")).toMatchObject({ status: "pending", attempts: 0 });
    expect(force(db, "p")).toBe(1);
    expect(row(db, "s").status).toBe("error");
  });

  it("path 3 with no parent (orphan section) → null", async () => {
    const db = fakeD1();
    const store = new Store(db);
    await store.upsertDiscovered([item("s", SECTION_SOURCE, { parent_id: "nope", staged_text: null })]);
    expect(await store.requeue("s")).toBeNull();
  });
});

// ---------- 1c/1d. /admin/requeue end to end ----------

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const requeue = async (env: any, id: string) => {
  const res = await worker.fetch(new Request(`https://x.example/admin/requeue?id=${id}`, { method: "POST", headers: { Authorization: "Bearer secret" } }), env, ctx);
  return { status: res.status, body: (await res.json()) as any };
};
const PAGE_URL = "https://www.laval.ca/code-test-3/";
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
async function crawlUntilDone(env: any, site: FakeSite, extra: object = {}, max = 20) {
  const reports = [];
  for (let i = 0; i < max; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500, ...extra });
    reports.push(r);
    if (!r.pending_left) break;
  }
  return reports;
}
/** Sections fail on embeddings while `fail.on`; the parent page is re-fetchable. */
async function setup(failSections: boolean) {
  const made = makeEnv();
  const { env, ai } = made;
  const site = new FakeSite();
  site.wp["pages"].push({ id: 9601, link: PAGE_URL, title: { rendered: "Code test 3" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: longPageHtml() } });
  const fail = { on: failSections, calls: 0 };
  const run = ai.run.bind(ai);
  (ai as any).run = async (m: string, input: { text: string[] }) => {
    if (input.text.some((t) => t.includes("Section de / part of"))) {
      fail.calls++;
      if (fail.on) throw new Error("AI down");
    }
    return run(m, input);
  };
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const reports = await crawlUntilDone(env, site);
  err.mockRestore();
  const store = new Store(env.DB);
  const db = (env.DB as any).raw;
  const parent = (await store.getDoc(PAGE_URL))!;
  const secs = () => db.prepare("SELECT id, status, attempts, error FROM documents WHERE parent_id = ? AND source = ? ORDER BY id").all(parent.id, SECTION_SOURCE) as any[];
  // Make the parent re-fetchable (its REST body is no longer staged once indexed).
  site.pageHtml = `<html><body><main class="main">${longPageHtml()}</main></body></html>`;
  const get = site.get.bind(site);
  site.get = async (url: string) => (url === PAGE_URL ? { ...(await get("https://www.laval.ca/reglements-permis/x/")), url } : get(url));
  return { ...made, site, store, db, parent, secs, fail, reports };
}

describe("a permanently failing section", () => {
  it("is tried once per run, ends 'error' after maxAttempts runs, and the crawl stops (no loop)", async () => {
    const { secs, fail, reports } = await setup(true);
    const n = secs().length;
    expect(n).toBeGreaterThan(1);
    expect(secs().every((s) => s.status === "error" && s.attempts === DEFAULTS.maxAttempts)).toBe(true);
    // One embed call per section per run at most.
    expect(fail.calls).toBe(n * DEFAULTS.maxAttempts);
    expect(reports.length).toBeLessThanOrEqual(DEFAULTS.maxAttempts + 1);
    expect(reports[reports.length - 1].pending_left).toBe(0);
  });
  it("requeuing the parent while it still fails: revived once, fails maxAttempts more times, then stops", async () => {
    const { env, site, secs, fail, parent } = await setup(true);
    const n = secs().length;
    fail.calls = 0;
    await requeue(env, parent.id);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    err.mockRestore();
    expect(secs().every((s) => s.status === "error")).toBe(true);
    expect(fail.calls).toBe(n * DEFAULTS.maxAttempts);
    expect(reports[reports.length - 1].pending_left).toBe(0);
    // A later normal crawl (same text, flag cleared) does not revive them again.
    fail.calls = 0;
    await crawlUntilDone(env, site, { indexOnly: true });
    expect(fail.calls).toBe(0);
  });
});

describe("/admin/requeue on a parent revives its errored sections end to end", () => {
  it("sections in 'error' are indexed after the parent is requeued; only the parent URL is fetched", async () => {
    const { env, site, secs, fail, parent } = await setup(true);
    fail.on = false;
    const res = await requeue(env, parent.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, id: parent.id, url: PAGE_URL, previous_status: "indexed" });
    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(secs().every((s) => s.status === "indexed" && s.attempts === 0 && s.error === null)).toBe(true);
    expect(site.log.filter((u) => u.includes("#"))).toEqual([]);
    // The wrapper in setup() serves PAGE_URL through another fixture URL: exactly one page request.
    expect(site.log.filter((u) => !u.endsWith("robots.txt"))).toEqual(["https://www.laval.ca/reglements-permis/x/"]);
  });
});

describe("/admin/requeue response fields (src/index.ts:121-141)", () => {
  it("section with staged text: id/url are the section's, previous_status 'error', note + parent_id", async () => {
    const { env, secs, parent, fail, site, store } = await setup(true);
    const s = secs()[0];
    const sec = (await store.getDoc(s.id))!;
    const res = await requeue(env, s.id);
    expect(res.body).toEqual({ ok: true, id: s.id, url: sec.url, previous_status: "error", note: expect.stringContaining("section"), parent_id: parent.id });
    fail.on = false;
    site.log = [];
    await crawlUntilDone(env, site, { indexOnly: true });
    expect(site.log).toEqual([]);
    expect((await store.getDoc(s.id))!.status).toBe("indexed");
  });
  it("indexed section (document_text only): previous_status 'indexed', note, parent_id; re-indexed without a request", async () => {
    const { env, secs, parent, site, store } = await setup(false);
    const s = secs()[0];
    expect(s.status).toBe("indexed");
    const res = await requeue(env, s.id);
    expect(res.body).toMatchObject({ ok: true, id: s.id, previous_status: "indexed", parent_id: parent.id, note: expect.any(String) });
    expect(res.body.parent_previous_status).toBeUndefined();
    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(site.log).toEqual([]);
    expect(reports[0].indexed).toBe(1);
  });
  it("section with no text: id/url are the parent's, previous_status the section's, parent_previous_status, section_id, note", async () => {
    const { env, secs, parent, db, fail, site, store } = await setup(true);
    const s = secs()[0];
    db.prepare("DELETE FROM staged_text WHERE doc_id = ?").run(s.id);
    db.prepare("DELETE FROM staged_text_parts WHERE doc_id = ?").run(s.id);
    const res = await requeue(env, s.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      id: parent.id,
      url: PAGE_URL,
      previous_status: "error",
      parent_previous_status: "indexed",
      note: expect.stringContaining("parent"),
      section_id: s.id,
    });
    fail.on = false;
    site.log = [];
    await crawlUntilDone(env, site, { indexOnly: true });
    expect((await store.getDoc(s.id))!.status).toBe("indexed");
    expect(secs().every((x) => x.status === "indexed")).toBe(true);
    expect(site.log.filter((u) => u.includes("#"))).toEqual([]);
  });
  it("by url works the same as by id", async () => {
    const { env, secs, store } = await setup(false);
    const sec = (await store.getDoc(secs()[0].id))!;
    const res = await worker.fetch(
      new Request(`https://x.example/admin/requeue?url=${encodeURIComponent(sec.url)}`, { method: "POST", headers: { Authorization: "Bearer secret" } }),
      env,
      ctx,
    );
    expect(((await res.json()) as any).id).toBe(sec.id);
  });
});

// ---------- 4. capText warning ----------

describe("the 'text truncated' warning", () => {
  async function runSection(text: string) {
    const { env } = makeEnv();
    const store = new Store(env.DB);
    await store.upsertDiscovered([
      { id: "sec0000000000001", url: "https://www.laval.ca/x/#s1", source: SECTION_SOURCE, kind: "page", title: "Sec", parent_id: "p", source_modified: "h", staged_text: text },
    ]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), maxIndex: 10, indexOnly: true });
    err.mockRestore();
    return { r, store };
  }
  const truncated = (errors: string[]) => errors.filter((e) => /truncated/.test(e));
  it("a section over maxTextBytes: warned once, stored text capped", async () => {
    const { r, store } = await runSection("Mot ".repeat(DEFAULTS.maxTextBytes / 4 + 10));
    expect(truncated(r.errors)).toHaveLength(1);
    expect(truncated(r.errors)[0]).toContain("https://www.laval.ca/x/#s1");
    expect(new TextEncoder().encode((await store.getText("sec0000000000001"))!).length).toBeLessThanOrEqual(DEFAULTS.maxTextBytes);
  });
  it("a section exactly maxTextBytes: no truncation warning", async () => {
    const { r, store } = await runSection("a".repeat(DEFAULTS.maxTextBytes));
    expect(truncated(r.errors)).toEqual([]);
    expect((await store.getText("sec0000000000001"))!.length).toBe(DEFAULTS.maxTextBytes);
  });
  it("a small section: no warning at all", async () => {
    const { r } = await runSection("Un court texte de section.");
    expect(r.errors).toEqual([]);
  });
  it("a long page that is split: no truncation warning", async () => {
    const { reports } = await setup(false);
    expect(reports.flatMap((r) => truncated(r.errors))).toEqual([]);
  });
});
