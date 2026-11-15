import type { Kind } from "./config";
import type { Env } from "./env";
import { embed } from "./extract";
import { logErrorName } from "./env";
import { Store, type DocRow } from "./store";

export interface SearchHit {
  doc: DocRow;
  score: number;
  chunkIds: string[];
}

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  degraded: boolean;
}

const RRF_K = 60;
const PER_DOC_CAP = 3;

/** FTS5 query: OR of quoted terms, prefix match on longer words, by-law numbers (L-13278, 1872-03) as phrases. */
export function ftsQuery(q: string): string | null {
  const terms = new Set<string>();
  for (const m of q.matchAll(/\b(?:[A-Za-z]{1,3}-\d+(?:[-.]\d+)*|\d+(?:[-.]\d+)+)\b/g)) terms.add(`"${m[0].replace(/"/g, "")}"`);
  const words = q
    .normalize("NFC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 && !STOP.has(w.toLowerCase()));
  for (const w of words) terms.add(w.length >= 5 ? `"${w}"*` : `"${w}"`);
  return terms.size ? [...terms].join(" OR ") : null;
}

const STOP = new Set(
  "le la les de des du un une et ou en au aux pour par sur dans est sont que qui quoi quel quelle quels quelles avec ce ces cette son sa ses leur leurs pas plus a à the of and or to in on for is are what when where how which who does do my me je mon ma mes nous vous il elle on".split(" "),
);

function capPerDoc(ids: { id: string; doc_id: string }[]): { id: string; doc_id: string }[] {
  const n = new Map<string, number>();
  return ids.filter((c) => {
    const k = (n.get(c.doc_id) ?? 0) + 1;
    n.set(c.doc_id, k);
    return k <= PER_DOC_CAP;
  });
}

const docOfChunk = (chunkId: string) => chunkId.slice(0, chunkId.lastIndexOf("-"));

export function monthAwareSince(doc: DocRow, since?: string): boolean {
  if (!since) return true;
  if (!doc.published_on) return false;
  if (doc.date_precision === "month") return doc.published_on.slice(0, 7) >= since.slice(0, 7);
  if (doc.date_precision === "year") return doc.published_on.slice(0, 4) >= since.slice(0, 4);
  return doc.published_on >= since;
}

/** An FTS5 MATCH expression the parser rejects (bad syntax), as opposed to a database failure. */
export function isFtsQueryError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bfts5\b|syntax error|malformed MATCH|unterminated string|unknown special query/i.test(msg) && !/SQLITE_(CORRUPT|IOERR|BUSY|LOCKED|FULL|CANTOPEN|NOMEM)|no such table/i.test(msg);
}

export async function hybridSearch(
  env: Env,
  q: { query: string; kinds?: Kind[]; since?: string; limit: number; offset: number },
): Promise<SearchResult> {
  const store = new Store(env.DB);
  const filter: VectorizeVectorMetadataFilter = {};
  if (q.kinds?.length) filter.kind = q.kinds.length === 1 ? q.kinds[0] : { $in: q.kinds };
  if (q.since) {
    // Widen to the 1st of the month so month-precision items still match; refined below.
    filter.date = { $gte: Number(`${q.since.slice(0, 7)}-01`.replaceAll("-", "")) };
  }

  const fts = ftsQuery(q.query);
  const [vec, kw] = await Promise.all([
    (async () => {
      try {
        const [v] = await embed(env.AI, [q.query]);
        const r = await env.VECTORIZE.query(v, { topK: 100, filter: Object.keys(filter).length ? filter : undefined, returnMetadata: "none" });
        return r.matches.map((m) => ({ id: m.id, doc_id: docOfChunk(m.id) }));
      } catch (e) {
        logErrorName("vector search failed", e);
        return null;
      }
    })(),
    // Only a query the FTS5 parser rejects falls back to vector-only search; a database failure surfaces.
    fts
      ? store.keywordSearch(fts, 200).catch((e) => {
          if (!isFtsQueryError(e)) throw e;
          logErrorName("fts query rejected", e);
          return null;
        })
      : Promise.resolve([]),
  ]);
  if (vec === null && kw === null) throw new Error("keyword and vector search both failed");

  const scores = new Map<string, { chunks: { id: string; s: number }[] }>();
  const add = (list: { id: string; doc_id: string }[]) =>
    capPerDoc(list).forEach((c, rank) => {
      const e = scores.get(c.doc_id) ?? { chunks: [] };
      const ex = e.chunks.find((x) => x.id === c.id);
      const s = 1 / (RRF_K + rank + 1);
      if (ex) ex.s += s;
      else e.chunks.push({ id: c.id, s });
      scores.set(c.doc_id, e);
    });
  if (vec) add(vec);
  if (kw) add(kw);

  const ranked = [...scores.entries()]
    .map(([docId, e]) => {
      const cs = e.chunks.sort((a, b) => b.s - a.s);
      return { docId, score: (cs[0]?.s ?? 0) + 0.25 * cs.slice(1, 3).reduce((t, c) => t + c.s, 0), chunkIds: cs.slice(0, 2).map((c) => c.id) };
    })
    .sort((a, b) => b.score - a.score);

  // No candidate means no documents query below: check the table is readable before answering "no match".
  if (!ranked.length) await store.probeDocuments();

  // Filter (status, kind, date) on the documents themselves before paginating.
  const docs = new Map((await store.docsByIds(ranked.map((r) => r.docId))).map((d) => [d.id, d]));
  const hits: SearchHit[] = [];
  for (const r of ranked) {
    const doc = docs.get(r.docId);
    if (!doc || doc.status !== "indexed") continue;
    if (q.kinds?.length && !q.kinds.includes(doc.kind)) continue;
    if (!monthAwareSince(doc, q.since)) continue;
    hits.push({ doc, score: r.score, chunkIds: r.chunkIds });
  }
  return { hits: hits.slice(q.offset, q.offset + q.limit), total: hits.length, degraded: vec === null };
}
