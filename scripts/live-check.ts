// Live check: runs the real crawler code against laval.ca through Bright Data, with
// throwaway storage (in-memory D1/Vectorize, hashed "embeddings", real unpdf).
// Hard cap: 60 Bright Data requests in total. Prints a report; saves raw responses.
//
// Usage: npx tsx scripts/live-check.ts [outDir]
// Key: $BRIGHT_DATA_API_KEY, else ~/.claude/brightdata.env (never printed).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SITE_ORIGIN, noticesPageUrl } from "../src/config";
import { runCrawl } from "../src/crawler";
import type { Env } from "../src/env";
import { PoliteFetcher, type FetchResult, type Fetcher } from "../src/fetcher";
import { parseNoticesPage, parseWpList, registryCode, wpListUrl } from "../src/parse";
import { Store, type DocRow } from "../src/store";
import { makeEnv } from "../test/helpers";

const BUDGET = 60;
const outDir = process.argv[2] ?? join(process.cwd(), ".live-check");
mkdirSync(outDir, { recursive: true });

function apiKey(): string {
  if (process.env.BRIGHT_DATA_API_KEY) return process.env.BRIGHT_DATA_API_KEY;
  const f = readFileSync(join(homedir(), ".claude", "brightdata.env"), "utf8");
  const m = /^BRIGHT_DATA_API_KEY=(.+)$/m.exec(f);
  if (!m) throw new Error("no BRIGHT_DATA_API_KEY");
  return m[1].trim().replace(/^["']|["']$/g, "");
}
const KEY = apiKey();

let used = 0;
const slug = (url: string) =>
  url.replace(/^https?:\/\//, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 110);
const save = (url: string, body: ArrayBuffer, ct: string) => {
  const ext = /pdf/.test(ct) ? ".pdf" : /json/.test(ct) ? ".json" : ".html";
  writeFileSync(join(outDir, slug(url) + ext), Buffer.from(body));
};

/** One raw Web Unlocker request, with response headers (for X-WP-Total). */
async function raw(url: string) {
  if (used >= BUDGET) throw new Error("live-check budget used up");
  used++;
  const r = await fetch("https://api.brightdata.com/request", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ zone: "web_unlocker", url, format: "raw" }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = await r.arrayBuffer();
  const ct = r.headers.get("content-type") || "";
  save(url, body, ct);
  return { status: Number(r.headers.get("x-brd-status-code") || r.status), headers: r.headers, text: new TextDecoder().decode(body), ct };
}

/** The crawler's fetcher: real PoliteFetcher, shared budget, cached, saved to disk. */
class CheckFetcher implements Fetcher {
  private inner: PoliteFetcher;
  private cache = new Map<string, FetchResult>();
  stubbed: string[] = [];
  constructor(env: Env) {
    this.inner = new PoliteFetcher(env, BUDGET);
  }
  get requests() {
    return this.inner.requests;
  }
  async get(url: string): Promise<FetchResult> {
    const hit = this.cache.get(url);
    if (hit) return hit;
    // Notices pages 2+ are checked separately (raw); the crawler gets an empty page so it
    // doesn't walk all ~30 pages on an empty database.
    if (/findstr%5Bpage%5D=([2-9]|\d\d)/.test(url)) {
      this.stubbed.push(url);
      return { url, status: 200, contentType: "text/html", body: new TextEncoder().encode("<html><main></main></html>").buffer as ArrayBuffer };
    }
    if (used >= BUDGET) throw new Error("live-check budget used up");
    used++;
    const r = await this.inner.get(url);
    save(url, r.body, r.contentType);
    this.cache.set(url, r);
    return r;
  }
  seed(url: string, text: string, ct: string) {
    this.cache.set(url, { url, status: 200, contentType: ct, body: new TextEncoder().encode(text).buffer as ArrayBuffer });
  }
}

const out: string[] = [];
const say = (s = "") => (console.log(s), out.push(s));
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 19);

// ---------- 1. Totals per type (X-WP-Total) ----------
say("# Live check " + new Date().toISOString());
say("\n## Totals per post type (per_page=1, X-WP-Total / X-WP-TotalPages)");
const TYPES = ["press-release", "regulation", "registry-document", "pages", "events", "posts", "facility", "municipal-permit"];
for (const t of TYPES) {
  const r = await raw(wpListUrl(t, { per_page: 1, _fields: "id" }));
  say(`- ${t}: HTTP ${r.status}, X-WP-Total=${r.headers.get("x-wp-total") ?? "(not forwarded)"}, X-WP-TotalPages=${r.headers.get("x-wp-totalpages") ?? "—"}`);
  if (t === TYPES[0]) say(`  (headers forwarded: ${[...r.headers.keys()].filter((h) => /^x-|link|content-type/i.test(h)).join(", ")})`);
}

// ---------- 2. WPML / English ----------
say("\n## English (WPML)");
for (const url of [
  wpListUrl("press-release", { lang: "en", per_page: 5, _fields: "id,link,title,date" }),
  `${SITE_ORIGIN}/en/wp-json/wp/v2/press-release?per_page=5&_fields=id,link,title,date`,
]) {
  const r = await raw(url);
  say(`- ${url}\n  HTTP ${r.status} ${r.ct}`);
  try {
    for (const it of JSON.parse(r.text) as any[]) say(`  · ${it.id} ${it.date} ${it.link}\n    ${it.title?.rendered}`);
  } catch {
    say(`  (not JSON) ${r.text.slice(0, 200).replace(/\s+/g, " ")}`);
  }
}

// ---------- 3. Notices pagination ----------
say("\n## Public notices pagination");
const p1 = await raw(noticesPageUrl(1));
const p2 = await raw(noticesPageUrl(2));
const n1 = parseNoticesPage(p1.text);
const n2 = parseNoticesPage(p2.text);
const overlap = n2.items.filter((i) => n1.items.some((j) => j.url === i.url)).length;
say(`- page 1: HTTP ${p1.status}, ${n1.items.length} items, lastPage=${n1.lastPage}, dates ${n1.items.at(-1)?.date}…${n1.items[0]?.date}`);
say(`- page 2: HTTP ${p2.status}, ${n2.items.length} items, lastPage=${n2.lastPage}, dates ${n2.items.at(-1)?.date}…${n2.items[0]?.date}`);
say(`- overlap page1∩page2: ${overlap} ${overlap === 0 && n2.items.length ? "OK (page 2 is a different page)" : "PROBLEM"}`);

// ---------- 4. Real crawler: discovery on recent windows ----------
const { env } = makeEnv({ FETCH_MODE: "brightdata", BRIGHT_DATA_API_KEY: KEY, BRIGHTDATA_ZONE: "web_unlocker", SWEEP_DAYS: "0" } as any);
const store = new Store(env.DB);
const db = (env.DB as any).raw as import("node:sqlite").DatabaseSync;
const fetcher = new CheckFetcher(env);
fetcher.seed(noticesPageUrl(1), p1.text, "text/html");
// Recent windows only, so each type is ~1 listing request.
const windows: Record<string, number> = { "press-release": 21, regulation: 120, "registry-document": 10, pages: 21 };
for (const [t, d] of Object.entries(windows)) await store.setJson(`wp_cursor:${t}`, { cursor: daysAgo(d) });
await store.setMeta("notices_backfilled", "1");

say("\n## Discovery (real runCrawl, recent windows)");
const disc = await runCrawl(env, { trigger: "admin", fetcher, maxIndex: 0, now: new Date() });
say("```json\n" + JSON.stringify({ discovered: disc.discovered, errors: disc.errors, blocked: disc.blocked, budget_exhausted: disc.budget_exhausted }, null, 1) + "\n```");

// ---------- 5. Index a sample ----------
const pending = db.prepare("SELECT d.*, (s.doc_id IS NOT NULL) AS staged FROM documents d LEFT JOIN staged_text s ON s.doc_id = d.id WHERE status = 'pending' ORDER BY published_on DESC").all() as any[];
const pick: string[] = [];
const take = (f: (d: any) => boolean, n: number) => pending.filter((d) => f(d) && !pick.includes(d.id)).slice(0, n).forEach((d) => pick.push(d.id));
take((d) => d.staged && d.kind === "news_release", 4);
take((d) => d.staged && d.kind === "page", 4);
take((d) => d.staged && d.kind === "by_law", 2);
take((d) => !d.staged && d.kind === "by_law", 2); // shells: fetched as pages, should link PDFs
take((d) => d.kind === "council_document" && registryCode(d.title).isCode, 3);
take((d) => d.kind === "council_document" && !registryCode(d.title).isCode, 3);
take((d) => d.kind === "public_notice", 3);
take((d) => d.kind === "attachment", 2);
const hold = () =>
  db.prepare("UPDATE documents SET status = 'held' WHERE status = 'pending' AND id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(pick));
hold();
say(`\n## Indexing ${pick.length} sampled documents (of ${pending.length} discovered)`);
const r1 = await runCrawl(env, { trigger: "admin", fetcher, indexOnly: true, maxIndex: 100 });
// Attachments found on fetched shells: index up to 3 of them.
const newAtt = db.prepare("SELECT id FROM documents WHERE status = 'pending' AND kind = 'attachment'").all() as any[];
newAtt.slice(0, 3).forEach((d) => pick.push(d.id));
hold();
const r2 = await runCrawl(env, { trigger: "admin", fetcher, indexOnly: true, maxIndex: 100 });
for (const r of [r1, r2]) say(`- run: indexed ${r.indexed}, dead ${r.dead}, failed ${r.failed}, errors ${JSON.stringify(r.errors)}${r.blocked ? ", BLOCKED " + r.blocked : ""}${r.budget_exhausted ? ", budget exhausted" : ""}`);

const rows = db.prepare("SELECT * FROM documents WHERE id IN (SELECT value FROM json_each(?)) ORDER BY kind").all(JSON.stringify(pick)) as unknown as DocRow[];
for (const d of rows) {
  const text = (await store.getText(d.id)) ?? "";
  say(`\n### [${d.kind}] ${d.status}${d.error ? ` (${d.error})` : ""} — ${d.title}`);
  say(`${d.url}  published ${d.published_on ?? "—"}  text ${d.text_length ?? 0} chars, ${d.chunk_count} chunks${d.parent_id ? "  (attachment)" : ""}`);
  if (text) say("> " + text.slice(0, 420).replace(/\s+/g, " "));
  const kids = db.prepare("SELECT url, title FROM documents WHERE parent_id = ?").all(d.id) as any[];
  if (kids.length) say(`  links ${kids.length} PDF(s): ${kids.slice(0, 4).map((k) => k.url).join(" , ")}`);
}

say(`\n## Requests: ${used} of ${BUDGET} (crawler ${fetcher.requests}); stubbed notices pages: ${fetcher.stubbed.length}`);
writeFileSync(join(outDir, "REPORT.md"), out.join("\n") + "\n");
console.log(`\nSaved raw responses and REPORT.md to ${outDir}`);
