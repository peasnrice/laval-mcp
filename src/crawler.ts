import { DEFAULTS, EXCLUDED_PATH_PREFIXES, SITE_ORIGIN, WP_SOURCES, noticesPageUrl, type WpSource } from "./config";
import { num, type Env } from "./env";
import { embed, isPdf, pdfToText } from "./extract";
import { BlockedError, BudgetExhausted, PoliteFetcher, asText, type FetchResult, type Fetcher } from "./fetcher";
import { parseNoticesPage, registryCode, registryCodeOf, titleFromMinutes, parseWpList, robotsDisallows, wpListUrl, type WpItem } from "./parse";
import { Store, type Discovered, type DocRow } from "./store";
import { capText, chunkText, docId, hasBody, htmlToText, mainHtml, pdfLinks, sha256Hex } from "./text";

export interface CrawlOptions {
  trigger: "cron" | "admin";
  maxRequests?: number;
  maxIndex?: number;
  /** Force the removal sweep this run. */
  sweep?: boolean;
  /** Skip discovery, only index the pending queue (backfill). */
  indexOnly?: boolean;
  fetcher?: Fetcher;
  now?: Date;
  /** Stop starting new documents after this long (default DEFAULTS.runTimeMs). */
  timeLimitMs?: number;
}

export interface CrawlReport {
  run_id: string;
  skipped?: string;
  discovered: Record<string, { added: number; requeued: number; seen: number; done: boolean }>;
  sweep?: { ran: boolean; removed: number; checked: Record<string, number>; aborted?: string };
  indexed: number;
  unchanged: number;
  failed: number;
  dead: number;
  pending_left?: number;
  requests: number;
  blocked?: string;
  budget_exhausted?: boolean;
  /** Stopped indexing early to stay inside the platform's time limit. */
  stopped_for_time?: boolean;
  errors: string[];
}

interface WpCursor {
  /** Last fully processed `modified` (site-local ISO). */
  cursor: string;
  /** Mid-pass state: the cursor this pass started from + next page + max seen. */
  pass?: { from: string; page: number; maxSeen: string; perPage?: number };
}

const excluded = (url: string) => {
  try {
    const u = new URL(url);
    return u.origin !== SITE_ORIGIN || EXCLUDED_PATH_PREFIXES.some((p) => (u.pathname + u.search).startsWith(p));
  } catch {
    return true;
  }
};

/** Cron expression of the daily delta run (wrangler.jsonc); every other cron is the backlog run. */
export const DAILY_CRON = "0 9 * * *";

const spentKey = (d: Date) => `spent:${d.toISOString().slice(0, 10)}`;

/** True once every source has been listed in full at least once. */
async function discoveryDone(store: Store): Promise<boolean> {
  if ((await store.getMeta("notices_backfilled")) !== "1") return false;
  for (const src of WP_SOURCES) {
    const c = await store.getJson<WpCursor>(`wp_cursor:${src.type}`);
    if (!c || c.pass) return false;
  }
  return true;
}

/**
 * Scheduled entry point. The daily cron runs the normal delta crawl. The hourly cron
 * works through the first-time backlog on Cloudflare (no laptop needed), within
 * DAILY_REQUEST_BUDGET Bright Data requests per UTC day, and does nothing — not even
 * one request — once discovery is complete and nothing is pending.
 */
export async function runScheduled(env: Env, cron: string, now = new Date(), fetcher?: Fetcher): Promise<CrawlReport | { skipped: string }> {
  const store = new Store(env.DB);
  if (cron === DAILY_CRON) return runCrawl(env, { trigger: "cron", now, fetcher });
  const done = await discoveryDone(store);
  const pending = (await store.counts()).pending ?? 0;
  if (done && pending === 0) return { skipped: "no backlog" };
  const left = num(env.DAILY_REQUEST_BUDGET, DEFAULTS.dailyRequestBudget) - Number((await store.getMeta(spentKey(now))) || 0);
  if (left <= 0) return { skipped: "daily request budget used" };
  const perRun = num(env.MAX_REQUESTS_PER_RUN, DEFAULTS.maxRequestsPerRun);
  return runCrawl(env, { trigger: "cron", now, fetcher, indexOnly: done, maxRequests: Math.min(perRun, left) });
}

export async function runCrawl(env: Env, opts: CrawlOptions): Promise<CrawlReport> {
  const store = new Store(env.DB);
  const startedAt = Date.now();
  const runId = crypto.randomUUID();
  const now = opts.now ?? new Date();
  const report: CrawlReport = { run_id: runId, discovered: {}, indexed: 0, unchanged: 0, failed: 0, dead: 0, requests: 0, errors: [] };

  const backoff = Number((await store.getMeta("backoff_until")) || 0);
  if (backoff > now.getTime()) {
    report.skipped = `backing off until ${new Date(backoff).toISOString()}`;
    return report;
  }
  if (!(await store.acquireLock("crawl", DEFAULTS.lockMs))) {
    report.skipped = "another crawl is running";
    return report;
  }
  await store.startRun(runId, opts.trigger);

  const budget = opts.maxRequests ?? num(env.MAX_REQUESTS_PER_RUN, DEFAULTS.maxRequestsPerRun);
  const fetcher = opts.fetcher ? new RunBudget(opts.fetcher, budget) : new PoliteFetcher(env, budget);
  try {
    if (!opts.indexOnly) {
      await checkRobots(store, fetcher);
      for (const src of WP_SOURCES) await discoverWp(env, store, fetcher, src, report, runId);
      await discoverNotices(store, fetcher, report);
      const sweepDays = num(env.SWEEP_DAYS, DEFAULTS.sweepDays);
      const lastSweep = Number((await store.getMeta("last_sweep")) || 0);
      if (opts.sweep || (sweepDays > 0 && now.getTime() - lastSweep > sweepDays * 86_400_000)) {
        await sweepRemovals(env, store, fetcher, report, runId);
        if (report.sweep?.ran && !report.sweep.aborted) await store.setMeta("last_sweep", String(now.getTime()));
      }
    }
    const deadline = startedAt + (opts.timeLimitMs ?? DEFAULTS.runTimeMs);
    await indexPending(env, store, fetcher, report, runId, opts.maxIndex ?? num(env.MAX_INDEX_PER_RUN, DEFAULTS.maxIndexPerRun), deadline);
  } catch (e) {
    if (e instanceof BlockedError) {
      report.blocked = `${e.reason} — ${e.url}`;
      await store.setMeta("backoff_until", String(Date.now() + DEFAULTS.backoffMs));
    } else if (e instanceof BudgetExhausted) {
      report.budget_exhausted = true;
    } else {
      console.error("crawl failed", e);
      report.errors.push(e instanceof Error ? e.message : String(e));
    }
  } finally {
    report.requests = fetcher.requests;
    report.errors = report.errors.map((m) => m.slice(0, 500));
    // Each step on its own: a D1 error here (e.g. "overloaded") must not skip the rest,
    // above all the lock release, or every later run is skipped for lockMs.
    const step = async (name: string, f: () => Promise<unknown>) => {
      try {
        await f();
      } catch (e) {
        console.error(`crawl cleanup: ${name} failed`, e instanceof Error ? e.message : e);
      }
    };
    // Every run counts toward today's Bright Data budget (see runScheduled).
    const sk = spentKey(now);
    await step("spend", async () => store.setMeta(sk, String(Number((await store.getMeta(sk)) || 0) + report.requests)));
    await step("counts", async () => (report.pending_left = (await store.counts()).pending ?? 0));
    await step("finishRun", () => store.finishRun(runId, report));
    await step("last_run", () => store.setJson("last_run", { at: new Date().toISOString(), report }));
    await step("releaseLock", () => store.releaseLock("crawl"));
  }
  return report;
}

/** Applies this run's request budget (and counts only this run) for a supplied fetcher. */
class RunBudget implements Fetcher {
  requests = 0;
  constructor(private inner: Fetcher, private budget: number) {}
  async get(url: string) {
    if (this.requests >= this.budget) throw new BudgetExhausted();
    this.requests++;
    return this.inner.get(url);
  }
}

async function checkRobots(store: Store, fetcher: Fetcher) {
  // Once a day, through the same fetcher as everything else (Bright Data unless
  // FETCH_MODE=direct): nothing in this code contacts laval.ca on its own.
  const cached = await store.getJson<{ at: number; disallow: string[] }>("robots");
  if (cached && Date.now() - cached.at < 86_400_000) return;
  try {
    const r = await fetcher.get(`${SITE_ORIGIN}/robots.txt`);
    if (r.status === 200) await store.setJson("robots", { at: Date.now(), disallow: robotsDisallows(asText(r)) });
  } catch (e) {
    if (e instanceof BlockedError || e instanceof BudgetExhausted) throw e;
  }
}

async function robotsAllowed(store: Store, url: string) {
  const rb = await store.getJson<{ disallow: string[] }>("robots");
  const path = new URL(url).pathname;
  return !(rb?.disallow ?? []).some((d) => path.startsWith(d));
}

// ---------- WordPress deltas ----------

function wpDiscovered(src: WpSource, it: WpItem, id: string): Discovered {
  let title = it.title || it.link;
  let published = it.date.slice(0, 10) || null;
  if (src.type === "registry-document") {
    // Coded titles carry the meeting date, which is more useful than the upload date.
    const code = registryCode(it.title);
    if (code.date) published = code.date;
  }
  const text = src.htmlBody ? htmlToText(it.contentHtml) : null;
  return {
    id,
    url: it.link,
    source: `wp:${src.type}`,
    source_id: String(it.id),
    kind: src.kind,
    title,
    published_on: published,
    date_precision: published ? "day" : null,
    source_modified: it.modified,
    // Empty REST bodies (by-law shells around a PDF) get fetched as pages instead.
    staged_text: hasBody(text) ? capText(`${title}\n\n${text}`, DEFAULTS.maxTextBytes) : null,
  };
}

async function discoverWp(env: Env, store: Store, fetcher: Fetcher, src: WpSource, report: CrawlReport, runId: string) {
  const key = `wp_cursor:${src.type}`;
  const state: WpCursor = (await store.getJson<WpCursor>(key)) ?? { cursor: "1970-01-01T00:00:00" };
  const stats = (report.discovered[src.type] = { added: 0, requeued: 0, seen: 0, done: false as boolean });
  if (!state.pass) {
    // Step back a little: WordPress compares `modified > after`, and items saved in the
    // same second as our cursor must not be missed. Re-seen items are cheap (hash check).
    const from = shiftIso(state.cursor, -DEFAULTS.cursorOverlapMs);
    state.pass = { from, page: 1, maxSeen: state.cursor };
  }
  const pass = state.pass;
  while (true) {
    const perPage = pass.perPage ?? DEFAULTS.wpPerPage;
    const url = wpListUrl(src.type, {
      modified_after: pass.from,
      orderby: "modified",
      order: "asc",
      per_page: perPage,
      page: pass.page,
      _fields: "id,date,modified,link,title,content",
    });
    let res: FetchResult;
    try {
      res = await fetcher.get(url);
    } catch (e) {
      // A listing that times out is too heavy too (live: pages page 5 → 502, then a 60 s
      // timeout); shrink it like a 5xx instead of backing off the whole crawl.
      if (!(e instanceof BlockedError && e.reason.startsWith("unreachable (timeout)"))) throw e;
      res = { url, status: 504, contentType: "", body: new ArrayBuffer(0) };
    }
    // WordPress answers 400 rest_post_invalid_page_number past the last page.
    if (res.status === 400 && /invalid_page_number/.test(asText(res))) break;
    if (res.status >= 500) {
      // Seen live: `pages` page 5 at per_page=100 → HTTP 502 every time (too heavy for the
      // site). Retry that stretch in smaller pages; skip a single item that still fails.
      const smaller = PAGE_SIZES.find((n) => n < perPage);
      if (smaller) {
        pass.page = (pass.page - 1) * (perPage / smaller) + 1;
        pass.perPage = smaller;
      } else {
        report.errors.push(`WP ${src.type}: skipped item #${pass.page} of this pass (HTTP ${res.status} even alone)`);
        pass.page++;
      }
      await store.setJson(key, state);
      continue;
    }
    if (res.status !== 200) throw new Error(`WP ${src.type} page ${pass.page}: HTTP ${res.status}`);
    const listed = parseWpList(asText(res));
    const items = listed.filter((it) => !excluded(it.link));
    stats.seen += items.length;
    const docs: Discovered[] = [];
    const attachments: Discovered[] = [];
    for (const it of items) {
      const d = wpDiscovered(src, it, await docId(it.link));
      docs.push(d);
      if (it.modified > pass.maxSeen) pass.maxSeen = it.modified;
      if (src.htmlBody) attachments.push(...(await attachmentDocs(it.contentHtml, d)));
    }
    const r = await store.upsertDiscovered(docs);
    const ra = await store.upsertDiscovered(attachments);
    stats.added += r.added + ra.added;
    stats.requeued += r.requeued + ra.requeued;
    // REST bodies are the source of truth for their links; shells (no body) are
    // fetched as pages and reconciled in indexOne instead.
    const withBody = docs.filter((d) => d.staged_text).map((d) => d.id);
    report.dead += await dropOrphans(env, store, withBody, new Set(attachments.map((a) => a.id)), runId);
    if (listed.length < perPage) break;
    pass.page++;
    // Back to full pages once past the stretch that needed small ones.
    const offset = (pass.page - 1) * perPage;
    if (perPage < DEFAULTS.wpPerPage && offset % DEFAULTS.wpPerPage === 0) {
      pass.page = offset / DEFAULTS.wpPerPage + 1;
      delete pass.perPage;
    }
    await store.setJson(key, state); // resume at the next page if the run stops
  }
  await store.setJson(key, { cursor: pass.maxSeen } satisfies WpCursor);
  stats.done = true;
}

async function attachmentDocs(html: string, parent: Discovered): Promise<Discovered[]> {
  const out: Discovered[] = [];
  for (const url of pdfLinks(html, SITE_ORIGIN)) {
    if (excluded(url)) continue;
    const file = decodeURIComponent(url.split("/").pop() || url).replace(/\.pdf$/i, "").replace(/[-_]+/g, " ");
    out.push({
      id: await docId(url),
      url,
      source: "attachment",
      kind: "attachment",
      category: parent.title,
      title: `${file} (PDF – ${parent.title})`,
      parent_id: parent.id,
      published_on: parent.published_on,
      date_precision: parent.date_precision,
    });
  }
  return out;
}

/** Attachments a page no longer links are gone (their vectors go too). */
async function dropOrphans(env: Env, store: Store, parentIds: string[], linked: Set<string>, runId: string): Promise<number> {
  const orphans = (await store.childrenOf(parentIds)).filter((c) => !linked.has(c.id));
  for (const o of orphans) await dead(env, store, o, "gone", runId, "no longer linked from its page");
  return orphans.length;
}

// ---------- Public notices ----------

async function discoverNotices(store: Store, fetcher: Fetcher, report: CrawlReport, allPages = false): Promise<Set<string>> {
  const stats = (report.discovered[allPages ? "notices_sweep" : "notices"] = { added: 0, requeued: 0, seen: 0, done: false as boolean });
  const seenUrls = new Set<string>();
  // Backfill: walk every page until done (resumable). Daily: stop at the first page with nothing new.
  const backfill = (await store.getMeta("notices_backfilled")) !== "1";
  let page = allPages ? 1 : Number((await store.getMeta("notices_next_page")) || 1);
  let lastPage = page;
  while (page <= lastPage) {
    const res = await fetcher.get(noticesPageUrl(page));
    if (res.status !== 200) throw new Error(`notices page ${page}: HTTP ${res.status}`);
    const parsed = parseNoticesPage(asText(res));
    lastPage = Math.max(lastPage, parsed.lastPage);
    stats.seen += parsed.items.length;
    const docs: Discovered[] = [];
    for (const n of parsed.items) {
      seenUrls.add(n.url);
      docs.push({
        id: await docId(n.url),
        url: n.url,
        source: "notices",
        kind: "public_notice",
        category: "Avis publics",
        title: n.title,
        summary: n.summary || null,
        published_on: n.date,
        date_precision: "day",
      });
    }
    const r = await store.upsertDiscovered(docs);
    stats.added += r.added;
    stats.requeued += r.requeued;
    if (!parsed.items.length) break;
    if (!allPages && !backfill && r.added === 0) break;
    page++;
    if (!allPages && backfill) await store.setMeta("notices_next_page", String(page));
  }
  if (!allPages && backfill) {
    await store.setMeta("notices_backfilled", "1");
    await store.deleteMeta("notices_next_page");
  }
  stats.done = true;
  return seenUrls;
}

// ---------- Removal sweep ----------

/**
 * Lists every live id per source (`_fields=id`, 100 per request: ~62 requests for
 * WordPress + 32 for notices, totals of 2026-11-14) and marks what disappeared as gone. Aborts without
 * removing anything if a listing fails or looks implausibly short.
 */
async function sweepRemovals(env: Env, store: Store, fetcher: Fetcher, report: CrawlReport, runId: string) {
  const sweep = (report.sweep = { ran: true, removed: 0, checked: {} as Record<string, number> } as NonNullable<CrawlReport["sweep"]>);
  const gone: DocRow[] = [];
  for (const src of WP_SOURCES) {
    const live = new Set<string>();
    for (let page = 1; ; page++) {
      const res = await fetcher.get(wpListUrl(src.type, { per_page: 100, page, _fields: "id", orderby: "id", order: "asc" }));
      if (res.status === 400 && /invalid_page_number/.test(asText(res))) break;
      if (res.status !== 200) {
        sweep.aborted = `${src.type} page ${page}: HTTP ${res.status}`;
        return;
      }
      const ids = (JSON.parse(asText(res)) as { id: number }[]).map((x) => String(x.id));
      ids.forEach((i) => live.add(i));
      if (ids.length < 100) break;
    }
    const known = await store.liveIdsBySource(`wp:${src.type}`);
    sweep.checked[src.type] = live.size;
    const missing = known.filter((k) => k.source_id && !live.has(k.source_id));
    if (known.length > 20 && missing.length > known.length * 0.2) {
      sweep.aborted = `${src.type}: ${missing.length}/${known.length} missing looks wrong, nothing removed`;
      return;
    }
    gone.push(...(await store.docsByIds(missing.map((m) => m.id))));
  }
  const seen = await discoverNotices(store, fetcher, report, true);
  const knownNotices = await store.liveIdsBySource("notices");
  sweep.checked.notices = seen.size;
  const missingNotices = knownNotices.filter((k) => !seen.has(k.url));
  if (knownNotices.length > 20 && missingNotices.length > knownNotices.length * 0.2) {
    sweep.aborted = `notices: ${missingNotices.length}/${knownNotices.length} missing looks wrong, nothing removed`;
    return;
  }
  gone.push(...(await store.docsByIds(missingNotices.map((m) => m.id))));
  // A removed page takes its attachments with it.
  gone.push(...(await store.childrenOf(gone.map((g) => g.id))));
  for (const doc of gone) await dead(env, store, doc, "gone", runId, "no longer listed on laval.ca");
  sweep.removed = gone.length;
}

// ---------- Indexing ----------

async function indexPending(env: Env, store: Store, fetcher: Fetcher, report: CrawlReport, runId: string, max: number, deadline: number) {
  const docs = await store.pending(max);
  for (const doc of docs) {
    if (Date.now() >= deadline) {
      report.stopped_for_time = true;
      break;
    }
    try {
      await indexOne(env, store, fetcher, doc, report, runId);
    } catch (e) {
      if (e instanceof BlockedError) {
        // A timeout on one document counts against it, so it can't stall the crawl forever.
        if (e.reason.startsWith("unreachable")) await store.markFailed(doc, e.message, DEFAULTS.maxAttempts);
        throw e;
      }
      if (e instanceof BudgetExhausted) throw e;
      report.failed++;
      report.errors.push(`${doc.url}: ${e instanceof Error ? e.message : String(e)}`);
      await store.markFailed(doc, e instanceof Error ? e.message : String(e), DEFAULTS.maxAttempts);
    }
  }
}

async function indexOne(env: Env, store: Store, fetcher: Fetcher, doc: DocRow, report: CrawlReport, runId: string) {
  // Coded council documents: hash and prefix with the code, not the derived title,
  // so re-indexing the same PDF stays "unchanged".
  const code = doc.kind === "council_document" ? registryCodeOf(doc.title) : null;
  const baseTitle = code ?? doc.title;
  let text = await store.stagedText(doc.id); // already checked with hasBody at discovery
  if (text === null) {
    if (!(await robotsAllowed(store, doc.url))) {
      await dead(env, store, doc, "gone", runId, "disallowed by robots.txt");
      report.dead++;
      return;
    }
    const res = await fetcher.get(doc.url);
    if (res.status === 404 || res.status === 410) {
      await dead(env, store, doc, "gone", runId, `HTTP ${res.status}`);
      report.dead++;
      return;
    }
    if (res.status === 413) {
      await dead(env, store, doc, "too_large", runId);
      report.dead++;
      return;
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    let body: string;
    if (isPdf(res.contentType, res.body)) {
      body = await pdfToText(env.AI, res.body, doc.url.split("/").pop() || "document.pdf");
    } else {
      const main = mainHtml(new TextDecoder().decode(res.body));
      body = htmlToText(main);
      // A page we had to fetch (e.g. a by-law shell) may link the real PDFs.
      const parent: Discovered = { id: doc.id, url: doc.url, source: doc.source, kind: doc.kind, title: doc.title, published_on: doc.published_on, date_precision: doc.date_precision };
      const atts = await attachmentDocs(main, parent);
      await store.upsertDiscovered(atts);
      report.dead += await dropOrphans(env, store, [doc.id], new Set(atts.map((a) => a.id)), runId);
    }
    if (!hasBody(body)) {
      await dead(env, store, doc, "empty", runId, "no extractable text (scanned PDF?)");
      report.dead++;
      return;
    }
    text = `${baseTitle}\n\n${body}`;
  }
  // D1 rows are capped at 2 MB: keep the stored text under maxTextBytes.
  text = capText(text, DEFAULTS.maxTextBytes);
  // Coded minutes/agendas: use the document's own first line as the title.
  let title: string | undefined;
  if (code) {
    const t = titleFromMinutes(text);
    if (t) title = `${t} [${code}]`;
  }
  const hash = await sha256Hex(text);
  if (hash === doc.content_hash && doc.chunk_count > 0) {
    await store.markUnchanged(doc, title);
    report.unchanged++;
    return;
  }
  const chunks = chunkText(text).slice(0, DEFAULTS.maxChunksPerDoc);
  const vectors = await embed(env.AI, chunks.map((c) => `${title ?? doc.title}\n${c}`));
  const date = doc.published_on ? Number(doc.published_on.replaceAll("-", "")) : 0;
  for (let i = 0; i < chunks.length; i += 500) {
    await env.VECTORIZE.upsert(
      vectors.slice(i, i + 500).map((values, j) => ({
        id: `${doc.id}-${i + j}`,
        values,
        metadata: { doc_id: doc.id, kind: doc.kind, lang: doc.lang, date },
      })),
    );
  }
  if (doc.chunk_count > chunks.length) {
    const stale = Array.from({ length: doc.chunk_count - chunks.length }, (_, k) => `${doc.id}-${chunks.length + k}`);
    await env.VECTORIZE.deleteByIds(stale);
  }
  await store.saveIndexed(doc, text, chunks, hash, runId, { title });
  report.indexed++;
}

/** gone / empty / too large: delete its vectors too, or they keep stealing search slots. */
async function dead(env: Env, store: Store, doc: DocRow, status: "gone" | "empty" | "too_large", runId: string, error?: string) {
  const ids = Array.from({ length: doc.chunk_count }, (_, k) => `${doc.id}-${k}`);
  for (let i = 0; i < ids.length; i += 500) await env.VECTORIZE.deleteByIds(ids.slice(i, i + 500));
  await store.markDead(doc, status, runId, error);
}

/** Page sizes tried in turn when a WordPress listing page fails with a 5xx (each divides the previous). */
const PAGE_SIZES = [100, 20, 5, 1];

function shiftIso(localIso: string, ms: number): string {
  const t = Date.parse(`${localIso}Z`);
  if (!Number.isFinite(t)) return localIso;
  return new Date(Math.max(0, t + ms)).toISOString().slice(0, 19);
}
