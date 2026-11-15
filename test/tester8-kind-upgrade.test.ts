// Independent tests (tester 8): kind upgrade on upsert (attachment -> public_notice), no downgrade, no churn.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import { SECTION_SOURCE, Store, type Discovered, type DocRow } from "../src/store";
import { docId } from "../src/text";
import { FakeSite, makeEnv } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const PDF = "https://www.laval.ca/wp-content/uploads/2026/10/Derogation-mineure-2.pdf";
const AVIS_PAGE = "https://www.laval.ca/organisation-municipale/avis-publics-memoires/avis-publics-tous/";

async function ids() {
  return { pdf: await docId(PDF), page: await docId(AVIS_PAGE) };
}
const attachment = (pdfId: string, pageId: string, over: Partial<Discovered> = {}): Discovered => ({
  id: pdfId,
  url: PDF,
  source: "attachment",
  kind: "attachment",
  category: "Avis publics",
  title: "Derogation mineure 2 (PDF – Avis publics)",
  parent_id: pageId,
  published_on: "2026-01-09",
  date_precision: "day",
  ...over,
});
const notice = (pdfId: string, over: Partial<Discovered> = {}): Discovered => ({
  id: pdfId,
  url: PDF,
  source: "notices",
  kind: "public_notice",
  category: "Avis publics",
  title: "Dérogation mineure – 1234, boulevard X",
  summary: "Séance du 2 novembre",
  published_on: "2026-11-02",
  date_precision: "day",
  ...over,
});
const row = (env: any, id: string) => env.DB.raw.prepare("SELECT * FROM documents WHERE id = ?").get(id) as DocRow;
const setIndexed = (env: any, id: string) =>
  env.DB.raw.prepare("UPDATE documents SET status='indexed', content_hash='h', chunk_count=1, force_reindex=0, attempts=0 WHERE id = ?").run(id);

describe("store: kind upgrade on upsert", () => {
  it("attachment first, then notices: upgrades to public_notice, source notices, parent null, notice title/date", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([attachment(pdf, page)]);
    const r = await s.upsertDiscovered([notice(pdf)]);
    const d = row(env, pdf);
    expect(d).toMatchObject({ kind: "public_notice", source: "notices", parent_id: null, title: "Dérogation mineure – 1234, boulevard X", published_on: "2026-11-02", status: "pending" });
    expect(r).toEqual({ added: 0, requeued: 0 }); // still pending: not a requeue
  });

  it("notices first, then attachment: never downgrades kind, source, title, parent, dates or summary", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([notice(pdf)]);
    setIndexed(env, pdf);
    const r = await s.upsertDiscovered([attachment(pdf, page, { summary: "other", source_modified: "2026-11-10T00:00:00" })]);
    const d = row(env, pdf);
    expect(d).toMatchObject({
      kind: "public_notice",
      source: "notices",
      parent_id: null,
      title: "Dérogation mineure – 1234, boulevard X",
      summary: "Séance du 2 novembre",
      published_on: "2026-11-02",
      status: "indexed",
      force_reindex: 0,
      source_modified: null,
    });
    expect(r.requeued).toBe(0);
  });

  it("an indexed attachment that gets upgraded is requeued with force_reindex=1, and counted as requeued", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([attachment(pdf, page)]);
    setIndexed(env, pdf);
    const r = await s.upsertDiscovered([notice(pdf)]);
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", status: "pending", force_reindex: 1, attempts: 0 });
    expect(r.requeued).toBe(1);
  });

  it("repeated sightings in both orders cause no churn (no requeue once settled)", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([attachment(pdf, page)]);
    await s.upsertDiscovered([notice(pdf)]);
    setIndexed(env, pdf);
    for (let i = 0; i < 5; i++) {
      const a = await s.upsertDiscovered([attachment(pdf, page)]);
      const n = await s.upsertDiscovered([notice(pdf)]);
      expect(a.requeued + n.requeued).toBe(0);
      expect(row(env, pdf)).toMatchObject({ status: "indexed", force_reindex: 0, kind: "public_notice", parent_id: null });
    }
  });

  it("an error row is not revived by a lower-priority sighting", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([notice(pdf)]);
    (env.DB as any).raw.prepare("UPDATE documents SET status='error', attempts=3, error='HTTP 500' WHERE id=?").run(pdf);
    await s.upsertDiscovered([attachment(pdf, page)]);
    expect(row(env, pdf)).toMatchObject({ status: "error", attempts: 3, kind: "public_notice" });
  });

  it("an upgraded row that was empty/error is not requeued just for the kind change", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const { pdf, page } = await ids();
    await s.upsertDiscovered([attachment(pdf, page)]);
    (env.DB as any).raw.prepare("UPDATE documents SET status='empty', error='x' WHERE id=?").run(pdf);
    await s.upsertDiscovered([notice(pdf)]);
    expect(row(env, pdf)).toMatchObject({ status: "empty", kind: "public_notice", force_reindex: 0 });
  });

  it("section rows: same-kind re-split keeps the existing rules (source_modified change requeues, same does not)", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const sec: Discovered = { id: "sec1", url: "https://www.laval.ca/x.pdf#s1", source: SECTION_SOURCE, kind: "by_law", title: "X — s1", summary: "s1", parent_id: "p1", source_modified: "hash1", staged_text: "X\n\nbody" };
    await s.upsertDiscovered([sec]);
    setIndexed(env, "sec1");
    expect((await s.upsertDiscovered([sec])).requeued).toBe(0);
    expect(row(env, "sec1").status).toBe("indexed");
    expect((await s.upsertDiscovered([{ ...sec, source_modified: "hash2" }])).requeued).toBe(1);
    expect(row(env, "sec1")).toMatchObject({ status: "pending", force_reindex: 0, parent_id: "p1", source: SECTION_SOURCE });
    // An error section gets another chance on re-split (old rule).
    (env.DB as any).raw.prepare("UPDATE documents SET status='error', attempts=3 WHERE id='sec1'").run();
    await s.upsertDiscovered([{ ...sec, source_modified: "hash2" }]);
    expect(row(env, "sec1")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("section rows of an upgraded document take the new kind on re-split and are re-indexed", async () => {
    const { env } = makeEnv();
    const s = new Store(env.DB);
    const sec: Discovered = { id: "sec2", url: `${PDF}#s1`, source: SECTION_SOURCE, kind: "attachment", title: "D — s1", parent_id: "p", source_modified: "h", staged_text: "D\n\nbody" };
    await s.upsertDiscovered([sec]);
    setIndexed(env, "sec2");
    await s.upsertDiscovered([{ ...sec, kind: "public_notice" }]);
    expect(row(env, "sec2")).toMatchObject({ kind: "public_notice", status: "pending", force_reindex: 1, source: SECTION_SOURCE, parent_id: "p" });
  });
});

// ---------- crawl level ----------

function noticesHtml(items: { url: string; title: string; date: string }[]) {
  const li = items
    .map(
      (n) => `<div class='public-notice-item'><time datetime='${n.date}T00:00:00'></time>
<a class='public-notice-item__inner' href='${n.url}'><span class='public-notice-item__title--span'>${n.title}</span></a>
<div class='public-notice-item__excerpt'><p>Résumé ${n.title}</p></div></div>`,
    )
    .join("\n");
  return `<html><body><main>${li}</main></body></html>`;
}

function site(opts: { pageLinksPdf: boolean; noticeListed: boolean; pageModified?: string }) {
  const s = new FakeSite();
  s.wp["press-release"] = [];
  s.wp["regulation"] = [];
  s.wp["registry-document"] = [];
  s.wp["pages"] = [
    {
      id: 7001,
      link: AVIS_PAGE,
      title: { rendered: "Avis publics" },
      date: "2026-01-09T10:00:00",
      modified: opts.pageModified ?? "2026-11-01T10:00:00",
      content: {
        rendered: `<p>Les avis publics de la Ville de Laval sont publiés ici chaque semaine, avec les dérogations mineures et les ventes pour taxes.</p>${
          opts.pageLinksPdf ? `<p><a href="${PDF}">Dérogation mineure 2</a></p>` : ""
        }<p>Autre: <a href="https://www.laval.ca/wp-content/uploads/2026/10/autre.pdf">autre</a></p>`,
      },
    },
  ];
  s.noticesHtml = noticesHtml(opts.noticeListed ? [{ url: PDF, title: "Dérogation mineure – 1234, boulevard X", date: "2026-11-02" }] : []);
  return s;
}
const crawl = (env: any, s: FakeSite, extra: any = {}) => runCrawl(env, { trigger: "admin", fetcher: s, maxIndex: 50, now: new Date("2026-11-15T12:00:00Z"), ...extra });
const changes = (env: any, id: string) => env.DB.raw.prepare("SELECT change, kind FROM changes WHERE doc_id = ? ORDER BY seq").all(id) as { change: string; kind: string }[];

describe("crawl: notice PDF also linked from the Avis publics page", () => {
  it("one run discovers both (WP first): row is public_notice/notices/parent null; daily repeats do not churn", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => {
      throw new Error(`direct fetch ${String(u)}`);
    });
    const { env } = makeEnv();
    const { pdf } = await ids();
    const s = site({ pageLinksPdf: true, noticeListed: true });
    const r1 = await crawl(env, s);
    expect(r1.errors).toEqual([]);
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", source: "notices", parent_id: null, status: "indexed" });
    const c1 = changes(env, pdf);
    // Five more daily runs, page modified again each time so the WP listing re-lists it.
    for (let i = 0; i < 5; i++) {
      s.wp["pages"][0].modified = `2026-11-1${i + 2}T10:00:00`;
      const r = await crawl(env, s);
      expect(r.errors).toEqual([]);
      expect(row(env, pdf)).toMatchObject({ kind: "public_notice", source: "notices", parent_id: null, status: "indexed", force_reindex: 0 });
    }
    expect(changes(env, pdf)).toEqual(c1); // no spurious "updated" rows
    expect(c1.filter((c) => c.change === "updated")).toEqual([]);
  });

  it("notices first (indexed), then the page links it: no downgrade, no requeue, no changelog row", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => {
      throw new Error(`direct fetch ${String(u)}`);
    });
    const { env } = makeEnv();
    const { pdf } = await ids();
    await crawl(env, site({ pageLinksPdf: false, noticeListed: true }));
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", status: "indexed" });
    const before = changes(env, pdf);
    const s = site({ pageLinksPdf: true, noticeListed: true, pageModified: "2026-11-14T10:00:00" });
    const r = await crawl(env, s);
    expect(r.errors).toEqual([]);
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", source: "notices", parent_id: null, status: "indexed" });
    expect(s.log.filter((u) => u === PDF)).toEqual([]); // not fetched again
    expect(changes(env, pdf)).toEqual(before);
  });

  it("attachment indexed first, upgraded later: re-indexed once (force), kind in vectors, no 'updated' changelog row", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => {
      throw new Error(`direct fetch ${String(u)}`);
    });
    const { env, vectorize } = makeEnv();
    const { pdf } = await ids();
    await crawl(env, site({ pageLinksPdf: true, noticeListed: false }));
    expect(row(env, pdf)).toMatchObject({ kind: "attachment", status: "indexed" });
    const s = site({ pageLinksPdf: true, noticeListed: true, pageModified: "2026-11-14T10:00:00" });
    await crawl(env, s);
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", source: "notices", parent_id: null, status: "indexed", force_reindex: 0 });
    expect(vectorize.vecs.get(`${pdf}-0`)?.metadata.kind).toBe("public_notice");
    expect(changes(env, pdf).filter((c) => c.change !== "added")).toEqual([]);
    // Next daily run: nothing more.
    s.log = [];
    s.wp["pages"][0].modified = "2026-11-15T10:00:00";
    await crawl(env, s);
    expect(s.log.filter((u) => u === PDF)).toEqual([]);
  });

  it("the page re-listed without the PDF: the notice is not marked gone by dropOrphans", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => {
      throw new Error(`direct fetch ${String(u)}`);
    });
    const { env } = makeEnv();
    const { pdf } = await ids();
    await crawl(env, site({ pageLinksPdf: true, noticeListed: true }));
    const r = await crawl(env, site({ pageLinksPdf: false, noticeListed: true, pageModified: "2026-11-14T10:00:00" }));
    expect(r.errors).toEqual([]);
    expect(row(env, pdf)).toMatchObject({ kind: "public_notice", status: "indexed" });
    expect(changes(env, pdf).map((c) => c.change)).not.toContain("removed");
  });

  it("sweep: a notice still listed survives; one dropped from the listing is removed even if the page still links it", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => {
      throw new Error(`direct fetch ${String(u)}`);
    });
    const { env } = makeEnv();
    const { pdf } = await ids();
    await crawl(env, site({ pageLinksPdf: true, noticeListed: true }));
    const r = await crawl(env, site({ pageLinksPdf: true, noticeListed: true }), { sweep: true });
    expect(r.sweep?.aborted).toBeUndefined();
    expect(row(env, pdf).status).toBe("indexed");
    const r2 = await crawl(env, site({ pageLinksPdf: true, noticeListed: false }), { sweep: true });
    expect(r2.sweep?.aborted).toBeUndefined();
    // Documented behaviour: the notice source owns it now, so it goes when the listing drops it.
    expect(row(env, pdf).status).toBe("gone");
  });
});
