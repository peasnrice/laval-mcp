// Independent tests: the force_reindex flag set by POST /admin/requeue (split-long-documents.md §8).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { SECTION_SOURCE, Store } from "../src/store";
import { FakeSite, makeEnv } from "./helpers";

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

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const call = (env: any, req: Request) => worker.fetch(req, env, ctx);
const requeue = (env: any, id: string) =>
  call(env, new Request(`https://x.example/admin/requeue?id=${id}`, { method: "POST", headers: { Authorization: "Bearer secret" } }));
const raw = (env: any) => (env.DB as any).raw;
const flagOf = (env: any, id: string) => (raw(env).prepare("SELECT force_reindex AS f FROM documents WHERE id = ?").get(id) as any).f;
const changeCount = (env: any) => (raw(env).prepare("SELECT COUNT(*) AS n FROM changes").get() as any).n;
const httpChanges = async (env: any) => ((await (await call(env, new Request("https://x.example/changes?since=2000-01-01&limit=500"))).json()) as any).changes;
const chunkCount = (env: any) => (raw(env).prepare("SELECT COUNT(*) AS n FROM chunks").get() as any).n;

async function crawlUntilDone(env: any, site: FakeSite, extra: object = {}) {
  const reports = [];
  for (let i = 0; i < 10; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 500, ...extra });
    reports.push(r);
    if (!r.pending_left) break;
  }
  return reports;
}

/** A PDF attachment of the first press release: fetched at index time, not staged. */
async function setup() {
  const made = makeEnv();
  const site = new FakeSite();
  await crawlUntilDone(made.env, site);
  const store = new Store(made.env.DB);
  const link = [...site.wp["press-release"][0].content!.rendered.matchAll(/href="([^"]+\.pdf)"/gi)][0][1];
  const doc = (await store.getDoc(link))!;
  expect(doc.status).toBe("indexed");
  expect(flagOf(made.env, doc.id)).toBe(0);
  return { ...made, site, store, doc };
}

describe("force_reindex (POST /admin/requeue)", () => {
  it("requeue → re-indexed even though the text is unchanged; flag cleared; no change logged", async () => {
    const { env, vectorize, site, store, doc } = await setup();
    const before = changeCount(env);
    const http = (await httpChanges(env)).length;
    expect((await requeue(env, doc.id)).status).toBe(200);
    expect(flagOf(env, doc.id)).toBe(1);
    expect((await store.getDoc(doc.id))!.status).toBe("pending");

    site.log = [];
    const [r] = await crawlUntilDone(env, site, { indexOnly: true });
    expect(site.log).toEqual([doc.url]);
    expect(r.errors).toEqual([]);
    expect(r.indexed).toBe(1);
    expect(r.unchanged).toBe(0);
    const after = (await store.getDoc(doc.id))!;
    expect(after.status).toBe("indexed");
    expect(after.content_hash).toBe(doc.content_hash);
    expect(flagOf(env, doc.id)).toBe(0);
    // Same text: nothing to tell users in the change log or /changes.
    expect(changeCount(env)).toBe(before);
    expect((await httpChanges(env)).length).toBe(http);
    expect(vectorize.vecs.size).toBe(chunkCount(env));

    // Requeued again later and still unchanged: re-indexed again (the flag was reset, then set again).
    await requeue(env, doc.id);
    const [r2] = await crawlUntilDone(env, site, { indexOnly: true });
    expect(r2.indexed).toBe(1);
    expect(flagOf(env, doc.id)).toBe(0);
  });

  it("a normal crawl of an unchanged document still counts as unchanged and never sets the flag", async () => {
    const { env, site, store } = await setup();
    const url = "https://www.laval.ca/documents/142802/";
    site.wp["registry-document"].find((i) => i.link === url)!.modified = "2026-11-21T10:00:00";
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
    expect(r.unchanged).toBeGreaterThanOrEqual(1);
    expect(r.indexed).toBe(0);
    expect((await store.getDoc(url))!.status).toBe("indexed");
    expect((raw(env).prepare("SELECT COUNT(*) AS n FROM documents WHERE force_reindex <> 0").get() as any).n).toBe(0);
  });

  it("a requeued document that fails (HTTP 500) keeps the flag, then is re-indexed when it succeeds", async () => {
    const { env, site, store, doc } = await setup();
    const before = changeCount(env);
    await requeue(env, doc.id);
    const get = site.get.bind(site);
    let fail = true;
    site.get = async (url: string) => {
      if (fail && url === doc.url) {
        site.requests++;
        site.log.push(url);
        return { url, status: 500, contentType: "text/html", body: new ArrayBuffer(0) };
      }
      return get(url);
    };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100, indexOnly: true });
    err.mockRestore();
    expect(r.failed).toBe(1);
    const mid = (await store.getDoc(doc.id))!;
    expect(mid.status).toBe("pending");
    expect(mid.attempts).toBe(1);
    expect(flagOf(env, doc.id)).toBe(1);
    // Still searchable meanwhile: its chunks were not touched.
    expect(mid.chunk_count).toBe(doc.chunk_count);

    fail = false;
    const r2 = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100, indexOnly: true });
    expect(r2.indexed).toBe(1);
    expect(r2.unchanged).toBe(0);
    const done = (await store.getDoc(doc.id))!;
    expect(done.status).toBe("indexed");
    expect(done.attempts).toBe(0);
    expect(flagOf(env, doc.id)).toBe(0);
    expect(changeCount(env)).toBe(before);
  });

  it("markDead clears the flag (a requeued document that is now 404 is gone, its removal logged once)", async () => {
    const { env, vectorize, site, store, doc } = await setup();
    await requeue(env, doc.id);
    const get = site.get.bind(site);
    site.get = async (url: string) => (url === doc.url ? { url, status: 404, contentType: "text/html", body: new ArrayBuffer(0) } : get(url));
    const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100, indexOnly: true });
    expect(r.dead).toBe(1);
    const gone = (await store.getDoc(doc.id))!;
    expect(gone.status).toBe("gone");
    expect(flagOf(env, doc.id)).toBe(0);
    expect([...vectorize.vecs.keys()].some((k) => k.startsWith(`${doc.id}-`))).toBe(false);
    const removed = await store.recentChanges({ since: "2000-01-01", change: "removed", limit: 10 });
    expect(removed.map((x) => x.url)).toEqual([doc.url]);
  });

  it("markDead clears the flag on a requeued document directly (Store API)", async () => {
    const { env, store, doc } = await setup();
    await store.requeue(doc.id);
    expect(flagOf(env, doc.id)).toBe(1);
    await store.markDead((await store.getDoc(doc.id))!, "too_large", "run-x");
    expect(flagOf(env, doc.id)).toBe(0);
  });
});

// ---------- a split document re-indexed by force with unchanged text ----------

const PAGE_URL = "https://www.laval.ca/code-test/";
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

describe("force_reindex on a split document", () => {
  it("re-indexes the parent, keeps its sections (no new requests for them), logs nothing for parent or sections", async () => {
    const { env, vectorize } = makeEnv();
    const site = new FakeSite();
    site.wp["pages"].push({ id: 9500, link: PAGE_URL, title: { rendered: "Code test" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: longPageHtml() } });
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const secs = () => raw(env).prepare("SELECT id, status, chunk_count, content_hash FROM documents WHERE parent_id = ? AND source = ? ORDER BY id").all(parent.id, SECTION_SOURCE) as any[];
    const before = secs();
    expect(before.length).toBeGreaterThan(1);
    expect(before.every((s) => s.status === "indexed")).toBe(true);
    const changes = changeCount(env);
    const http = (await httpChanges(env)).length;

    // Requeuing the parent: its REST text is no longer staged, so it re-fetches the page.
    // FakeSite serves page HTML only under /reglements-permis/, so give it the same body there.
    site.pageHtml = `<html><body><main class="main">${longPageHtml()}</main></body></html>`;
    const get = site.get.bind(site);
    site.get = async (url: string) => (url === PAGE_URL ? { ...(await get("https://www.laval.ca/reglements-permis/x/")), url } : get(url));
    expect((await requeue(env, parent.id)).status).toBe(200);
    site.log = [];
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    expect(site.log.length).toBe(1); // the page only (logged under the URL served for it), never a section
    expect(site.log.some((u) => u.includes("#"))).toBe(false);
    expect(reports[0].errors).toEqual([]);
    const p = (await store.getDoc(PAGE_URL))!;
    expect(p.status).toBe("indexed");
    expect(flagOf(env, parent.id)).toBe(0);
    // Same text, same sections: none dropped, none logged, all still indexed.
    expect(p.content_hash).toBe(parent.content_hash);
    expect(secs()).toEqual(before);
    expect(reports.reduce((n, r) => n + r.dead, 0)).toBe(0);
    expect(changeCount(env)).toBe(changes);
    const after = await httpChanges(env);
    expect(after.length).toBe(http);
    expect(after.some((x: any) => String(x.url).includes("#"))).toBe(false);
    expect(vectorize.vecs.size).toBe(chunkCount(env));
  });

  it("requeuing a section directly does not leave it failing (its text is only staged when the parent is split)", async () => {
    const { env } = makeEnv();
    const site = new FakeSite();
    site.wp["pages"].push({ id: 9500, link: PAGE_URL, title: { rendered: "Code test" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: longPageHtml() } });
    await crawlUntilDone(env, site);
    const store = new Store(env.DB);
    const parent = (await store.getDoc(PAGE_URL))!;
    const sec = (raw(env).prepare("SELECT id FROM documents WHERE parent_id = ? AND source = ? LIMIT 1").get(parent.id, SECTION_SOURCE) as any).id;
    // BUG (minor): src/store.ts:314-319 requeues a section like any document; src/crawler.ts:454
    // then throws "section text missing" on every run until it is marked 'error'. Expected:
    // refuse (400) or requeue its parent instead.
    const res = await requeue(env, sec);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const reports = await crawlUntilDone(env, site, { indexOnly: true });
    err.mockRestore();
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(res.status === 400 || (await store.getDoc(sec))!.status === "indexed").toBe(true);
  });
});
