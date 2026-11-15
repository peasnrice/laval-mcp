import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import { DEFAULTS } from "../src/config";
import { SECTION_SOURCE, Store } from "../src/store";
import { FakeSite, fixtureText, makeEnv } from "./helpers";

/** Nothing may contact laval.ca except through the fetcher (Bright Data in production). */
const noDirectFetch = async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
};
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => vi.unstubAllGlobals());

async function fullCrawl(env: any, site: FakeSite) {
  let last;
  for (let i = 0; i < 10; i++) {
    last = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    if (!last.pending_left) break;
  }
  return last!;
}

describe("crawler", () => {
  it("backfills everything, then a quiet day costs only the delta checks", async () => {
    const { env, vectorize } = makeEnv();
    const site = new FakeSite();
    const first = await fullCrawl(env, site);
    expect(first.errors).toEqual([]);
    const store = new Store(env.DB);
    const counts = await store.counts();
    expect(counts.indexed).toBeGreaterThanOrEqual(3 + 3 + 3 + 1 + 5); // wp items + notices
    expect(counts.pending ?? 0).toBe(0);
    expect(vectorize.vecs.size).toBe(counts.chunks);

    const added = await store.recentChanges({ since: "2000-01-01", change: "added", limit: 500 });
    expect(added.length).toBe(counts.indexed);

    // Next day, nothing changed on the site.
    site.requests = 0;
    site.log = [];
    const quiet = await runCrawl(env, { trigger: "cron", fetcher: site });
    expect(quiet.indexed).toBe(0);
    // 4 WordPress delta queries + 1 notices page; the overlap window re-sees nothing old.
    expect(site.requests).toBe(5);
    expect(site.log.every((u) => /modified_after|avis-publics/.test(u))).toBe(true);
  });

  it("re-indexes only changed text and logs it; ignores modified-only bumps", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    await fullCrawl(env, site);
    const store = new Store(env.DB);

    const pr = site.wp["press-release"];
    // Real change
    pr[1].content = { rendered: "<p>Texte entièrement révisé du communiqué sur le Festival NUM, nouvelle programmation.</p>" };
    pr[1].modified = "2026-11-20T10:00:00";
    // Timestamp bump, same text
    pr[2].modified = "2026-11-20T11:00:00";

    const r = await runCrawl(env, { trigger: "cron", fetcher: site });
    expect(r.indexed).toBe(1);
    expect(r.unchanged).toBe(1);
    const updated = await store.recentChanges({ since: "2000-01-01", change: "updated", limit: 10 });
    expect(updated.map((u) => u.url)).toEqual([pr[1].link]);
  });

  it("removal sweep marks vanished items gone and deletes their vectors", async () => {
    const { env, vectorize } = makeEnv();
    const site = new FakeSite();
    await fullCrawl(env, site);
    const store = new Store(env.DB);
    const victim = site.wp["press-release"][0];
    const doc = (await store.getDoc(victim.link))!;
    expect(doc.status).toBe("indexed");
    site.wp["press-release"] = site.wp["press-release"].slice(1);

    const r = await runCrawl(env, { trigger: "admin", fetcher: site, sweep: true });
    expect(r.sweep?.aborted).toBeUndefined();
    // the release + its 2 PDF attachments
    expect(r.sweep?.removed).toBe(3);
    expect((await store.getDoc(victim.link))!.status).toBe("gone");
    expect([...vectorize.vecs.keys()].some((k) => k.startsWith(doc.id))).toBe(false);
    const removed = await store.recentChanges({ since: "2000-01-01", change: "removed", limit: 10 });
    expect(removed.map((x) => x.url)).toContain(victim.link);
  });

  it("refuses to remove anything when a listing looks implausibly short", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    // pretend a larger index
    site.wp["registry-document"] = Array.from({ length: 30 }, (_, i) => ({
      id: 1000 + i,
      link: `https://www.laval.ca/documents/${1000 + i}/`,
      title: { rendered: `CE_PV_PUB_09h00_2026_10_${String(1 + (i % 28)).padStart(2, "0")}` },
      date: "2026-10-01T10:00:00",
      modified: "2026-10-01T10:00:00",
    }));
    await fullCrawl(env, site);
    site.wp["registry-document"] = site.wp["registry-document"].slice(0, 5);
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, sweep: true });
    expect(r.sweep?.aborted).toMatch(/looks wrong/);
    expect(r.sweep?.removed).toBe(0);
  });

  it("backs off on a bot check and does not penalise documents", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    site.blockNext = true;
    const r = await runCrawl(env, { trigger: "cron", fetcher: site });
    expect(r.blocked).toMatch(/bot check/);
    const next = await runCrawl(env, { trigger: "cron", fetcher: site });
    expect(next.skipped).toMatch(/backing off/);
  });

  it("resumes discovery when the request budget runs out", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    site.budget = 2;
    const r = await runCrawl(env, { trigger: "cron", fetcher: site });
    expect(r.budget_exhausted).toBe(true);
    site.budget = Infinity;
    const r2 = await fullCrawl(env, site);
    expect(r2.errors).toEqual([]);
    expect((await new Store(env.DB).counts()).indexed).toBeGreaterThan(10);
  });

  it("never runs two crawls at once", async () => {
    const { env } = makeEnv();
    const store = new Store(env.DB);
    await store.acquireLock("crawl", 60_000);
    const r = await runCrawl(env, { trigger: "cron", fetcher: new FakeSite() });
    expect(r.skipped).toMatch(/another crawl/);
  });
});

describe("council documents", () => {
  it("titles coded minutes from the document itself", async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    await fullCrawl(env, new FakeSite());
    const doc = (await new Store(env.DB).getDoc("https://www.laval.ca/documents/142802/"))!;
    expect(doc.status).toBe("indexed");
    expect(doc.published_on).toBe("2026-11-11");
    expect(doc.title).toMatch(/^Procès-verbal d.une séance à huis clos du comité exécutif .* \[CE_PV_HC_09h07_2026_11_11\]$/);
  });
});

describe("size limits", () => {
  // Under the split spec (split-long-documents.md §1-3) an over-limit document is not truncated any
  // more: the parent becomes a table of contents and its text is indexed in sections.
  it("keeps stored text under D1's row limit and splits big discovery batches", async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const db: any = env.DB;
    // Record every bound string (D1: 2,000,000 bytes per value) and each documents upsert's rows.
    const binds: { sql: string; args: unknown[] }[] = [];
    const prepare = db.prepare;
    db.prepare = (sql: string) => {
      const st = prepare(sql);
      const bind = st.bind.bind(st);
      st.bind = (...args: unknown[]) => {
        binds.push({ sql, args });
        return bind(...args);
      };
      return st;
    };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const site = new FakeSite();
    const END = "Fin du règlement numéro";
    const huge = (i: number) => "<p>" + "Règlement sur le stationnement. ".repeat(60_000) + `</p><p>${END} ${i}.</p>`; // ~1.9 MB
    site.wp["pages"] = Array.from({ length: 3 }, (_, i) => ({
      id: 9100 + i,
      link: `https://www.laval.ca/grande-page-${i}/`,
      title: { rendered: `Grande page ${i}` },
      date: "2026-10-01T10:00:00",
      modified: "2026-10-01T10:00:00",
      content: { rendered: huge(i) },
    }));
    const last = await fullCrawl(env, site);
    expect(last.errors).toEqual([]);
    expect(last.pending_left ?? 0).toBe(0);
    const store = new Store(env.DB);

    // Discovery batches were split: no documents upsert carries two of the big pages.
    const upserts = binds.filter((b) => /INSERT INTO documents/.test(b.sql)).map((b) => String(b.args[0]));
    for (const u of upserts) expect((u.match(/grande-page-\d\/"/g) ?? []).length).toBeLessThanOrEqual(1);
    // No bound value reaches D1's 2 MB limit.
    const maxBound = Math.max(...binds.flatMap((b) => b.args.map((a) => (typeof a === "string" ? bytes(a) : 0))));
    expect(maxBound).toBeLessThan(2_000_000);

    for (let i = 0; i < 3; i++) {
      const doc = (await store.getDoc(`https://www.laval.ca/grande-page-${i}/`))!;
      expect(doc.status).toBe("indexed");
      // The parent is a short table of contents, not a truncated copy.
      const ptext = (await store.getText(doc.id))!;
      expect(ptext).not.toContain("text truncated");
      expect(ptext.length).toBeLessThan(20_000);
      const secs = db.raw.prepare("SELECT id, status, chunk_count FROM documents WHERE parent_id = ? AND source = ?").all(doc.id, SECTION_SOURCE) as any[];
      expect(secs.length).toBeGreaterThan(1);
      let all = "";
      for (const s of secs) {
        expect(s.status).toBe("indexed");
        expect(ptext).toContain(s.id);
        const t = (await store.getText(s.id))!;
        expect(bytes(t)).toBeLessThanOrEqual(DEFAULTS.maxTextBytes);
        expect(s.chunk_count).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
        all += t;
      }
      // Nothing lost: the end of the page is searchable in some section.
      // BUG: src/crawler.ts:211 caps a REST body at maxTextBytes (capText) when it is staged at
      // discovery, so everything past 1.5 MB of an HTML page is dropped before it can be split.
      expect(all.includes(`${END} ${i}.`), "end of page indexed").toBe(true);
      expect(all.includes("text truncated"), "a section is truncated").toBe(false);
      expect(all.split("Règlement sur le stationnement.").length - 1).toBeGreaterThanOrEqual(60_000);
    }
    // Every stored row stays under D1's row limit.
    for (const table of ["document_text", "staged_text"]) {
      const max = (db.raw.prepare(`SELECT MAX(length(CAST(text AS BLOB))) AS n FROM ${table}`).get() as any).n ?? 0;
      expect(max, table).toBeLessThan(2_000_000);
    }
  });
});

describe("review fixes", () => {
  const bump = (it: { modified: string }, t: string) => (it.modified = t);

  it("keeps the derived title of coded minutes across re-discovery and unchanged re-index", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    await fullCrawl(env, site);
    const store = new Store(env.DB);
    const url = "https://www.laval.ca/documents/142802/";
    const derived = (await store.getDoc(url))!.title;
    expect(derived).toMatch(/\[CE_PV_HC_09h07_2026_11_11\]$/);

    // Same PDF, new `modified`: re-discovered (bare code in REST), re-fetched, text unchanged.
    bump(site.wp["registry-document"].find((i) => i.link === url)!, "2026-11-21T10:00:00");
    await runCrawl(env, { trigger: "admin", indexOnly: false, fetcher: site, maxIndex: 0 });
    expect((await store.getDoc(url))!.title).toBe(derived); // pending, title kept
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    expect(r.unchanged).toBeGreaterThanOrEqual(1);
    expect(r.indexed).toBe(0);
    const doc = (await store.getDoc(url))!;
    expect(doc.status).toBe("indexed");
    expect(doc.title).toBe(derived);
    // Not logged as an update.
    expect((await store.recentChanges({ since: "2000-01-01", change: "updated", limit: 10 })).length).toBe(0);
  });

  it("marks a PDF gone when its press release stops linking it", async () => {
    const { env, vectorize } = makeEnv();
    const site = new FakeSite();
    await fullCrawl(env, site);
    const store = new Store(env.DB);
    const pr = site.wp["press-release"][0];
    const links = [...pr.content!.rendered.matchAll(/href="([^"]+\.pdf)"/gi)].map((m) => m[1]);
    expect(links.length).toBe(2);
    const [keep, drop] = links;
    const dropDoc = (await store.getDoc(drop))!;
    expect(dropDoc.status).toBe("indexed");

    pr.content = { rendered: pr.content!.rendered.replace(new RegExp(`<a[^>]*href="${drop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>.*?</a>`, "s"), "") };
    bump(pr, "2026-11-21T10:00:00");
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    expect(r.dead).toBe(1);
    expect((await store.getDoc(drop))!.status).toBe("gone");
    expect((await store.getDoc(keep))!.status).toBe("indexed");
    expect([...vectorize.vecs.keys()].some((k) => k.startsWith(`${dropDoc.id}-`))).toBe(false);
    const removed = await store.recentChanges({ since: "2000-01-01", change: "removed", limit: 10 });
    expect(removed.map((x) => x.url)).toEqual([drop]);
  });

  it("keeps a by-law shell's PDFs on re-discovery, drops them when the page stops linking", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    const pdf = "https://www.laval.ca/wp-content/uploads/2026/01/reglement-l-13133.pdf";
    const withLink = site.pageHtml.replace(/<main([^>]*)>/i, `<main$1><p><a href="${pdf}">Règlement L-13133 (PDF)</a></p>`);
    expect(withLink).not.toBe(site.pageHtml);
    site.pageHtml = withLink;
    await fullCrawl(env, site);
    const store = new Store(env.DB);
    expect((await store.getDoc(pdf))!.status).toBe("indexed");

    // The REST body is still empty: re-discovery must not treat that as "no links".
    const shell = site.wp["regulation"].find((i) => i.link.endsWith("reglement-l-13133/"))!;
    bump(shell, "2026-11-21T10:00:00");
    await fullCrawl(env, site);
    expect((await store.getDoc(pdf))!.status).toBe("indexed");

    site.pageHtml = withLink.replace(/<p><a href="[^"]+">Règlement L-13133 \(PDF\)<\/a><\/p>/, "");
    bump(shell, "2026-11-22T10:00:00");
    await fullCrawl(env, site);
    expect((await store.getDoc(pdf))!.status).toBe("gone");
  });

  it("logs request-path errors without their message", async () => {
    const { logErrorName } = await import("../src/env");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logErrorName("fts failed", new Error('fts5: syntax error near "ma question privée"'));
    expect(JSON.stringify(spy.mock.calls)).not.toContain("question");
    spy.mockRestore();
  });
});

describe("scheduled runs on Cloudflare", () => {
  const HOURLY = "30 * * * *";
  it("works through the backlog hourly, then makes no requests once it is empty", async () => {
    const { runScheduled } = await import("../src/crawler");
    const { env } = makeEnv({ MAX_INDEX_PER_RUN: "5" } as any);
    const site = new FakeSite();
    const store = new Store(env.DB);
    for (let i = 0; i < 20; i++) {
      const r: any = await runScheduled(env, HOURLY, new Date(), site);
      if (r.skipped === "no backlog") break;
    }
    expect((await store.counts()).pending ?? 0).toBe(0);
    expect((await store.counts()).indexed).toBeGreaterThan(10);
    const before = site.requests;
    expect(await runScheduled(env, HOURLY, new Date(), site)).toEqual({ skipped: "no backlog" });
    expect(site.requests).toBe(before);
  });

  it("stops for the day when the daily request budget is spent", async () => {
    const { runScheduled } = await import("../src/crawler");
    const { env } = makeEnv({ DAILY_REQUEST_BUDGET: "6", MAX_INDEX_PER_RUN: "100" } as any);
    const site = new FakeSite();
    const day = new Date("2026-11-20T10:30:00Z");
    for (let i = 0; i < 5; i++) await runScheduled(env, HOURLY, day, site);
    expect(site.requests).toBeLessThanOrEqual(6);
    expect(await runScheduled(env, HOURLY, day, site)).toEqual({ skipped: "daily request budget used" });
    // Next day the budget is fresh.
    const r: any = await runScheduled(env, HOURLY, new Date("2026-11-21T10:30:00Z"), site);
    expect(r.skipped).toBeUndefined();
  });

  it("runs the normal daily crawl on the daily cron", async () => {
    const { runScheduled, DAILY_CRON } = await import("../src/crawler");
    const { env } = makeEnv();
    const r: any = await runScheduled(env, DAILY_CRON, new Date(), new FakeSite());
    expect(Object.keys(r.discovered)).toContain("press-release");
  });
});

describe("D1 load (live failure 2026-11-15: 'D1 DB is overloaded')", () => {
  it("keeps page bodies out of the batch JSON that D1 parses per field", async () => {
    const { env } = makeEnv();
    const db: any = env.DB;
    const binds: { sql: string; max: number }[] = [];
    const prepare = db.prepare;
    db.prepare = (sql: string) => {
      const st = prepare(sql);
      const bind = st.bind.bind(st);
      st.bind = (...args: unknown[]) => {
        binds.push({ sql, max: Math.max(0, ...args.map((a) => (typeof a === "string" ? a.length : 0))) });
        return bind(...args);
      };
      return st;
    };
    const site = new FakeSite();
    const body = "<p>" + "Collecte, horaires et secteurs de Laval. ".repeat(800) + "</p>"; // ~33 KB each
    site.wp["pages"] = Array.from({ length: 100 }, (_, i) => ({
      id: 9200 + i, link: `https://www.laval.ca/page-${i}/`, title: { rendered: `Page ${i}` },
      date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: body },
    }));
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    const docJson = binds.filter((b) => /INSERT INTO documents/.test(b.sql)).map((b) => b.max);
    expect(Math.max(...docJson)).toBeLessThan(60_000); // 100 rows of metadata, no bodies
    const st = new Store(env.DB);
    expect(await st.stagedText((await st.getDoc("https://www.laval.ca/page-7/"))!.id)).toContain("Collecte, horaires");
  });

  it("releases the lock even when D1 fails during cleanup", async () => {
    const { env } = makeEnv();
    const db: any = env.DB;
    const prepare = db.prepare;
    let fail = true;
    db.prepare = (sql: string) => {
      if (fail && /GROUP BY status/.test(sql)) throw new Error("D1_ERROR: D1 DB is overloaded.");
      return prepare(sql);
    };
    const r = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), maxIndex: 0 });
    expect(r.run_id).toBeTruthy();
    fail = false;
    const next = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), maxIndex: 0 });
    expect(next.skipped).toBeUndefined();
  });
});

describe("WordPress listing pages that fail with 5xx (live: pages page 5 → 502)", () => {
  it("retries that stretch in smaller pages, skips one item that fails alone, then returns to 100", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    site.wp["pages"] = Array.from({ length: 260 }, (_, i) => ({
      id: 9300 + i, link: `https://www.laval.ca/p-${i}/`, title: { rendered: `Page ${i}` },
      date: "2026-10-01T10:00:00", modified: `2026-10-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
      content: { rendered: `<p>Contenu de la page numéro ${i} sur les services municipaux de Laval.</p>` },
    }));
    const heavy = 9300 + 130, poison = 9300 + 131;
    const perPages: number[] = [];
    site.failListing = (type, per, slice) => {
      if (type !== "pages") return false;
      perPages.push(per);
      const ids = slice.map((s) => s.id);
      if (ids.includes(poison)) return true;
      // The real site answered 502 first and then timed out on the same page.
      if (ids.includes(heavy) && per > 5) return per === 100 ? "timeout" : true;
      return false;
    };
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    expect(r.discovered.pages.done).toBe(true);
    expect(r.errors).toEqual([expect.stringMatching(/skipped item #132/)]);
    const store = new Store(env.DB);
    expect(await store.getDoc("https://www.laval.ca/p-130/")).toBeTruthy(); // heavy, fetched at per_page 5
    expect(await store.getDoc("https://www.laval.ca/p-131/")).toBeNull(); // poison, skipped
    expect(await store.getDoc("https://www.laval.ca/p-259/")).toBeTruthy();
    expect(perPages).toContain(1);
    expect(perPages.at(-1)).toBe(100); // back to full pages afterwards
  });

  it("resumes at the next page, not the last finished one", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    site.wp["pages"] = Array.from({ length: 250 }, (_, i) => ({
      id: 9600 + i, link: `https://www.laval.ca/q-${i}/`, title: { rendered: `Q ${i}` },
      date: "2026-10-01T10:00:00", modified: `2026-10-02T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
      content: { rendered: `<p>Texte de la page ${i} pour les citoyens de Laval, assez long.</p>` },
    }));
    site.budget = 6; // robots.txt + 3 small WP sources + pages page 1 + page 2, then the budget runs out
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    const saved = await new Store(env.DB).getJson<any>("wp_cursor:pages");
    expect(saved.pass.page).toBe(3);
    site.budget = Infinity;
    site.log = [];
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    expect(site.log.find((u) => u.includes("/wp/v2/pages"))).toMatch(/[?&]page=3(&|$)/);
  });
});

describe("time limit (Cron Triggers stop at 15 min)", () => {
  it("stops starting new documents once the run's time is up, and cleans up", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 0 });
    const before = (await new Store(env.DB).counts()).pending;
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, timeLimitMs: 0, indexOnly: true });
    expect(r.stopped_for_time).toBe(true);
    expect(r.indexed).toBe(0);
    expect((await new Store(env.DB).counts()).pending).toBe(before);
    const next = await runCrawl(env, { trigger: "admin", fetcher: site, indexOnly: true, maxIndex: 3 });
    expect(next.skipped).toBeUndefined();
    expect(next.indexed).toBe(3);
  });
});
