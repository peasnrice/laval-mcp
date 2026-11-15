import type { Kind } from "./config";
import type { Env } from "./env";
import { embed } from "./extract";
import { logErrorName } from "./env";
import { Store, type DocRow, type TitleRow } from "./store";

export type MatchStrength = "strong" | "weak";

export interface SearchHit {
  doc: DocRow;
  score: number;
  chunkIds: string[];
  /** See matchStrength(); null when not checked (the query is not in French, see queryLooksFrench). */
  strength: MatchStrength | null;
  /** The query's identifier (e.g. "L-13022") found in this document, else null. */
  identifier: string | null;
  /** Query identifiers and distinctive words not found in the title, summary or matched passages. */
  missingTerms: string[];
}

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  degraded: boolean;
  /** "strong" when at least one result up to this page is strong, "weak" when none is; null with no results or when not checked. */
  strength: MatchStrength | null;
  /** False when match strength was not checked (query not in French and no identifier). */
  checked: boolean;
  /** Identifiers found in the query (canonical form, e.g. "L-13022"). */
  identifiers: string[];
  /** Documents whose title or URL has a query identifier but that are not searchable (pending, empty, error...). */
  unindexed: TitleRow[];
  /** Texts of the hits' chunks, by chunk id (loaded for the match check; reused for snippets). */
  texts: Map<string, string>;
}

// ---------- exact identifiers (by-law numbers, contract and resolution codes) ----------

export interface QueryIdentifier {
  /** Canonical form: letters upper-cased, parts joined with "-" (e.g. "L-13022", "CE-20261118-12"). */
  label: string;
  /** Matches the identifier in a title, URL or text, with any dash, a space or no separator. */
  re: RegExp;
  /** LIKE patterns for the documents table (title / URL). */
  likes: string[];
  /** FTS5 phrases (unicode61 splits "L-13022" into "l" "13022"; "L13022" is one token). */
  fts: string[];
}

const DASHES = "-\u2010\u2011\u2012\u2013\u2014";

/** City prefixes that may be typed with a space ("L 13022", "DOS 3484"); upper case only, so "ce 2026" is not one. */
export const SPACED_PREFIXES = ["L", "CDU", "DOS", "CE", "CM", "SD"];

/**
 * Identifiers in a query: 1 to 4 letters, then digits, with more dash- or dot-separated
 * parts allowed: L-13022, CDU-1, DOS-3484, CE-20261118-12, CDU-1-10.
 * - With a dash: a single letter needs 3 digits or more, so "à-2" or "T-4" do not count.
 * - With no separator ("L13022"): 3 digits or more after any prefix.
 * - With a space ("L 13022"): only the upper-case SPACED_PREFIXES, with 3 digits or more,
 *   so "A 100" or "ce 2026" are not identifiers.
 */
export function queryIdentifiers(q: string): QueryIdentifier[] {
  const out = new Map<string, QueryIdentifier>();
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:(${SPACED_PREFIXES.join("|")}) +|([A-Za-z]{1,4})([${DASHES}])?)(\\d+(?:[-.]\\d+)*)(?![\\p{L}\\p{N}])`,
    "gu",
  );
  for (const m of q.normalize("NFC").matchAll(re)) {
    const spaced = m[1] !== undefined;
    const letters = (m[1] ?? m[2]).toUpperCase();
    const parts = m[4].split(/[-.]/);
    const dashed = !spaced && m[3] !== undefined;
    if (dashed ? letters.length === 1 && parts[0].length < 3 : parts[0].length < 3) continue;
    const label = `${letters}-${parts.join("-")}`;
    if (out.has(label)) continue;
    const tail = parts.join(`[${DASHES}.]`);
    out.set(label, {
      label,
      // Not followed by a digit, or by "-1" / ".1": CDU-1 is not its amendment CDU-1-10.
      re: new RegExp(`(?<![\\p{L}\\p{N}])${letters}[${DASHES}\\s]?${tail}(?!\\p{N}|[${DASHES}.]\\p{N})`, "iu"),
      likes: [`%${letters}-${parts.join("-")}%`, `%${letters} ${parts.join("-")}%`, `%${letters}${parts.join("-")}%`, `%${letters}\u2013${parts.join("-")}%`],
      fts: [`"${letters}-${parts.join("-")}"`, `"${letters}${parts[0]}"`],
    });
  }
  return [...out.values()];
}

// ---------- match strength ----------

/** Words too common in questions (or on every laval.ca page) to say whether a result is on topic. */
const NOT_DISTINCTIVE = new Set(
  "quand comment pourquoi combien ou où y il ils elles faut peut peux puis dois doit etre être avoir fait faire ville laval city can could should will would there about with from this that these those info information informations renseignements savoir trouver find tell know liste list document documents lieu annee year aujourd hui".split(" "),
);

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Light plural folding, so "terrains" matches "terrain" and "synthétiques" matches "synthétique". */
const stem = (w: string) => (w.length > 4 && /[sx]$/.test(w) ? w.slice(0, -1) : w);
const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** A distinctive query word: its folded, plural-folded stem (for matching) and the word as typed. */
export interface Term {
  stem: string;
  word: string;
}

/** The query's distinctive words, identifiers removed: what an on-topic result should contain. */
export function distinctiveTerms(q: string, ids: QueryIdentifier[] = queryIdentifiers(q)): Term[] {
  let rest = q.normalize("NFC");
  for (const id of ids) rest = rest.replace(new RegExp(id.re.source, "giu"), " ");
  const out = new Map<string, Term>();
  for (const word of rest.split(/[^\p{L}\p{N}]+/u)) {
    const w = fold(word);
    if (w.length < 2 || STOP.has(w) || NOT_DISTINCTIVE.has(w)) continue;
    if (!out.has(stem(w))) out.set(stem(w), { stem: stem(w), word });
  }
  return [...out.values()];
}

/** True when `text` has the term: same stem, or (5+ letters, like the FTS prefix match) a word starting with it. */
function hasTerm(tokens: Set<string>, term: string): boolean {
  if (tokens.has(term)) return true;
  if (term.length < 5) return false;
  for (const t of tokens) if (t.startsWith(term)) return true;
  return false;
}

/**
 * Whether one result matches the query closely, from words only (deterministic, no scores):
 * - the query has an identifier: strong only when the result contains one exactly;
 * - otherwise: strong when the title, summary and matched passages contain every
 *   distinctive word of the query, or all but one when the query has 4 or more;
 * - a query with no distinctive word gives strong (nothing to check against).
 * Vector scores are left out on purpose: their scale depends on the embedding model, so a
 * threshold would not carry over between models or to tests.
 */
export function matchStrength(
  ids: QueryIdentifier[],
  terms: Term[],
  doc: { title: string; url: string; summary?: string | null },
  texts: string[],
): { strength: MatchStrength; identifier: string | null; missingTerms: string[] } {
  const all = [doc.title, doc.url, doc.summary ?? "", ...texts].join("\n");
  const found = ids.find((i) => i.re.test(all));
  const tokens = new Set(words([doc.title, doc.summary ?? "", ...texts].join("\n")).map(stem));
  const missingWords = terms.filter((t) => !hasTerm(tokens, t.stem)).map((t) => t.word);
  const missingIds = ids.filter((i) => !i.re.test(all)).map((i) => i.label);
  const missingTerms = [...missingIds, ...missingWords];
  if (ids.length) return { strength: found ? "strong" : "weak", identifier: found?.label ?? null, missingTerms };
  const allowed = terms.length >= 4 ? 1 : 0;
  return { strength: missingWords.length <= allowed ? "strong" : "weak", identifier: null, missingTerms };
}

/** French function words: one of them, an accent or an elision (l', d', qu') marks a query as French. */
const FRENCH_FUNCTION_WORDS = new Set(
  "le la les des du de un une et ou en pour sur dans au aux avec par chez est sont quel quelle quels quelles quand comment pourquoi combien quoi qui que mon ma mes son sa ses leur leurs ce cette ces il elle ils elles je nous vous pas".split(" "),
);

/**
 * A query with no accent and no French function word counts as French only when more than
 * this share of its distinctive words (numbers left out) occur in the indexed text.
 */
export const FRENCH_VOCAB_SHARE = 0.5;

/** The words (folded, numbers left out) whose presence in the index decides the language. */
export function vocabularyWords(q: string): string[] {
  return [...new Set(distinctiveTerms(q).map((t) => fold(t.word)).filter((w) => !/^\p{N}+$/u.test(w)))];
}

/** True when the query has an accent, an elision or a French function word: French without asking the index. */
export function obviouslyFrench(q: string): boolean {
  if (/[àâçéèêëîïôûùüÿœæ]/i.test(q)) return true;
  if (/(?<![\p{L}])(?:[dljmnst]|qu)['\u2019]\p{L}/iu.test(q)) return true;
  return words(q).some((w) => FRENCH_FUNCTION_WORDS.has(w));
}

/**
 * Whether match strength can be checked for this query, i.e. it looks French:
 * - an accent, an elision or a French function word: yes;
 * - otherwise more than half of its distinctive words (numbers left out) must be in `vocab`,
 *   the words found in the indexed (French) text. "taxes municipales" is French;
 *   "noise complaint", "dog licence" or "snow removal" are not;
 * - no vocab given (or no word to look up): only the first rule applies, except that a
 *   query with no word to look up (e.g. "2026") counts as French.
 * Word matching cannot judge an English query against French documents, so its strength is null.
 */
export function queryLooksFrench(q: string, vocab?: ReadonlySet<string>): boolean {
  if (obviouslyFrench(q)) return true;
  const ws = vocabularyWords(q);
  if (!ws.length) return true;
  if (!vocab) return false;
  return ws.filter((w) => vocab.has(w)).length > ws.length * FRENCH_VOCAB_SHARE;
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
  "le la les de des du un une et ou en au aux pour par sur dans est sont que qui quoi quel quelle quels quelles avec ce ces cette son sa ses leur leurs pas plus a à the of and or to in for is are what when where how which who does do my me je mon ma mes nous vous il elle on".split(" "),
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
  const ids = queryIdentifiers(q.query);
  const ftsRejected = (tag: string) => (e: unknown) => {
    if (!isFtsQueryError(e)) throw e;
    logErrorName(tag, e);
    return null;
  };
  const [vec, kw, idTitled, idChunks] = await Promise.all([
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
    fts ? store.keywordSearch(fts, 200).catch(ftsRejected("fts query rejected")) : Promise.resolve([]),
    // Exact identifiers: documents titled with one, and passages that contain one.
    ids.length ? store.docsTitleOrUrlLike(ids.flatMap((i) => i.likes)) : Promise.resolve([]),
    ids.length ? store.keywordSearch(ids.flatMap((i) => i.fts).join(" OR "), 200).catch(ftsRejected("identifier fts query rejected")) : Promise.resolve([]),
  ]);
  if (vec === null && kw === null) throw new Error("keyword and vector search both failed");

  const texts = new Map<string, string>();
  const hasId = (s: string) => ids.some((i) => i.re.test(s));
  // FTS ignores punctuation ("L 13022", "L. 13022"): keep the passages that really have the identifier.
  let idText: { id: string; doc_id: string }[] = [];
  if (idChunks?.length) {
    for (const [k, v] of await store.chunkTexts(idChunks.map((c) => c.id))) texts.set(k, v);
    idText = idChunks.filter((c) => hasId(texts.get(c.id) ?? ""));
  }
  const titled = idTitled.filter((d) => hasId(`${d.title}\n${d.url}`));
  const titledIds = new Set(titled.map((d) => d.id));
  const idTextDocs = new Set(idText.map((c) => c.doc_id));
  const idTextChunks = new Set(idText.map((c) => c.id));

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
  add(idText);
  // A document titled with the identifier is a candidate even when no passage was retrieved.
  for (const d of titled) if (!scores.has(d.id) && d.status === "indexed" && d.chunk_count > 0) scores.set(d.id, { chunks: [{ id: `${d.id}-0`, s: 0 }] });

  // Exact identifier in the title or URL first, then in the text, then everything else.
  const tier = (docId: string) => (titledIds.has(docId) ? 0 : idTextDocs.has(docId) ? 1 : 2);
  const ranked = [...scores.entries()]
    .map(([docId, e]) => {
      const cs = e.chunks.sort((a, b) => b.s - a.s);
      // The snippet shows the identifier when a passage has it.
      const idx = cs.findIndex((c) => idTextChunks.has(c.id));
      if (idx > 0) cs.unshift(...cs.splice(idx, 1));
      return { docId, tier: tier(docId), score: (cs[0]?.s ?? 0) + 0.25 * cs.slice(1, 3).reduce((t, c) => t + c.s, 0), chunkIds: cs.slice(0, 3).map((c) => c.id) };
    })
    .sort((a, b) => a.tier - b.tier || b.score - a.score);

  // No candidate means no documents query below: check the table is readable before answering "no match".
  if (!ranked.length) await store.probeDocuments();

  // Filter (status, kind, date) on the documents themselves before paginating.
  const docs = new Map((await store.docsByIds(ranked.map((r) => r.docId))).map((d) => [d.id, d]));
  const kept: { doc: DocRow; score: number; chunkIds: string[] }[] = [];
  for (const r of ranked) {
    const doc = docs.get(r.docId);
    if (!doc || doc.status !== "indexed") continue;
    if (q.kinds?.length && !q.kinds.includes(doc.kind)) continue;
    if (!monthAwareSince(doc, q.since)) continue;
    kept.push({ doc, score: r.score, chunkIds: r.chunkIds });
  }

  // Match strength for every result up to this page, from the passages already retrieved.
  const upTo = kept.slice(0, q.offset + q.limit);
  const need = upTo.flatMap((h) => h.chunkIds).filter((id) => !texts.has(id));
  if (need.length) for (const [k, v] of await store.chunkTexts(need)) texts.set(k, v);
  const terms = distinctiveTerms(q.query, ids);
  // An identifier is checked in any language; words only when the query looks French.
  let checked = ids.length > 0 || obviouslyFrench(q.query);
  if (!checked && upTo.length) {
    const ws = vocabularyWords(q.query);
    checked = queryLooksFrench(q.query, ws.length ? await store.knownWords(ws) : undefined);
  }
  const judged: SearchHit[] = upTo.map((h) => {
    const m = matchStrength(ids, terms, h.doc, h.chunkIds.map((id) => texts.get(id) ?? ""));
    return { ...h, ...m, strength: checked ? m.strength : null };
  });
  const page = judged.slice(q.offset);
  const unindexed = titled.filter((d) => d.status !== "indexed" && (!q.kinds?.length || q.kinds.includes(d.kind))).slice(0, 3);
  return {
    hits: page,
    total: kept.length,
    degraded: vec === null,
    strength: page.length && checked ? (judged.some((h) => h.strength === "strong") ? "strong" : "weak") : null,
    checked,
    identifiers: ids.map((i) => i.label),
    unindexed,
    texts,
  };
}
