import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import { Store } from "../src/store";
import { FakeSite, fixtureText, makeEnv } from "./helpers";

beforeEach(() => {
  // robots.txt is fetched directly (it is not behind the bot check).
  vi.stubGlobal("fetch", async () => new Response(fixtureText("robots.txt")));
});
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

  it("backs off for an hour on a bot check and does not penalise documents", async () => {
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
    vi.stubGlobal("fetch", async () => new Response(fixtureText("robots.txt")));
    const { env } = makeEnv();
    await fullCrawl(env, new FakeSite());
    const doc = (await new Store(env.DB).getDoc("https://www.laval.ca/documents/142802/"))!;
    expect(doc.status).toBe("indexed");
    expect(doc.published_on).toBe("2026-11-11");
    expect(doc.title).toMatch(/^Procès-verbal d.une séance à huis clos du comité exécutif .* \[CE_PV_HC_09h07_2026_11_11\]$/);
  });
});

describe("size limits", () => {
  it("keeps stored text under D1's row limit and splits big discovery batches", async () => {
    vi.stubGlobal("fetch", async () => new Response(fixtureText("robots.txt")));
    const { env } = makeEnv();
    const site = new FakeSite();
    const huge = "<p>" + "Règlement sur le stationnement. ".repeat(60_000) + "</p>"; // ~1.9 MB
    site.wp["pages"] = Array.from({ length: 3 }, (_, i) => ({
      id: 9100 + i,
      link: `https://www.laval.ca/grande-page-${i}/`,
      title: { rendered: `Grande page ${i}` },
      date: "2026-10-01T10:00:00",
      modified: "2026-10-01T10:00:00",
      content: { rendered: huge },
    }));
    await fullCrawl(env, site);
    const store = new Store(env.DB);
    const doc = (await store.getDoc("https://www.laval.ca/grande-page-0/"))!;
    expect(doc.status).toBe("indexed");
    const text = (await store.getText(doc.id))!;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1_500_000);
    expect(text).toContain("text truncated");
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
