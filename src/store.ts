import { DEFAULTS, KIND_PRIORITY, type Kind } from "./config";
import { pairCut } from "./text";

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Characters per staged_text row: at most 4 UTF-8 bytes each, so a part stays under D1's 2 MB row limit. */
const STAGED_PART_CHARS = 400_000;

/** Cuts `text` into pieces of at most `max` UTF-16 units (max + 1 when max = 1 meets an emoji), never inside a surrogate pair; joined, they give `text` back. */
export function textParts(text: string, max: number): string[] {
  max = max >= 1 ? Math.floor(max) : 1; // 0, negative or NaN would never move forward
  const out: string[] = [];
  for (let i = 0; i < text.length || !out.length; ) {
    const end = pairCut(text, Math.min(text.length, i + max), i);
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export interface DocRow {
  id: string;
  url: string;
  source: string;
  source_id: string | null;
  kind: Kind;
  category: string | null;
  title: string;
  summary: string | null;
  lang: string;
  alt_url: string | null;
  parent_id: string | null;
  published_on: string | null;
  date_precision: string | null;
  source_modified: string | null;
  first_seen: string;
  last_seen: string;
  status: string;
  attempts: number;
  error: string | null;
  content_hash: string | null;
  text_length: number | null;
  chunk_count: number;
  indexed_at: string | null;
  /** 1 after /admin/requeue: re-index even if the text hash is unchanged. */
  force_reindex?: number;
}

/** The columns docsTitleOrUrlLike returns. */
export type TitleRow = Pick<DocRow, "id" | "url" | "title" | "status" | "kind" | "chunk_count">;

export interface Discovered {
  id: string;
  url: string;
  source: string;
  source_id?: string | null;
  kind: Kind;
  category?: string | null;
  title: string;
  summary?: string | null;
  parent_id?: string | null;
  published_on?: string | null;
  date_precision?: string | null;
  source_modified?: string | null;
  /** Defaults to "fr" for a new row; never changes an existing one. */
  lang?: string | null;
  /** Text already in hand (REST content); null = must be fetched. */
  staged_text?: string | null;
}

/**
 * `source` of a section of a long document (see splitSections): a child row with
 * parent_id = the document, its text staged at split time. Sections stay out of the
 * changelog and list_updates; the parent's own entry covers them.
 */
export const SECTION_SOURCE = "section";

const nowIso = () => new Date().toISOString();

/** SQL rank of a kind column in KIND_PRIORITY (0 = highest priority). */
const kindRank = (col: string) => `(CASE ${col} ${KIND_PRIORITY.map((k, i) => `WHEN '${k}' THEN ${i}`).join(" ")} ELSE 99 END)`;
/** In the upsert's ON CONFLICT: the incoming row has a higher-priority kind (upgrade) or a lower one. */
const UP = `${kindRank("excluded.kind")} < ${kindRank("documents.kind")}`;
const DOWN = `${kindRank("excluded.kind")} > ${kindRank("documents.kind")}`;
const REQUEUE = `(documents.status = 'gone'
               OR (NOT ${DOWN} AND documents.source_modified IS NOT excluded.source_modified AND documents.status <> 'pending')
               OR (${UP} AND documents.status = 'indexed')
               OR (documents.source = ?3 AND documents.status = 'error'))`;

/** Pending documents published this many days ago or later are indexed before the rest of the backlog. */
export const RECENT_DAYS = 30;

export class Store {
  constructor(private db: D1Database) {}

  // ---------- meta ----------
  async getMeta(key: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first<{ value: string }>();
    return r?.value ?? null;
  }
  async setMeta(key: string, value: string): Promise<void> {
    await this.db
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, value)
      .run();
  }
  async deleteMeta(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  }
  async getJson<T>(key: string): Promise<T | null> {
    const v = await this.getMeta(key);
    return v ? (JSON.parse(v) as T) : null;
  }
  setJson(key: string, value: unknown) {
    return this.setMeta(key, JSON.stringify(value));
  }

  /** Expiring lock; returns true if acquired. */
  async acquireLock(name: string, ms: number): Promise<boolean> {
    const now = Date.now();
    const r = await this.db
      .prepare(
        `INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < ?3`,
      )
      .bind(`lock:${name}`, String(now + ms), now)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }
  releaseLock(name: string) {
    return this.deleteMeta(`lock:${name}`);
  }

  // ---------- discovery ----------
  /**
   * Upsert discovered documents in 3 statements (D1 counts statements per invocation).
   * A known document goes back to "pending" when its source `modified` changed or it
   * had been marked gone. Returns how many rows are new.
   */
  async upsertDiscovered(items: Discovered[]): Promise<{ added: number; requeued: number }> {
    if (!items.length) return { added: 0, requeued: 0 };
    // Keep each bound JSON parameter well under D1's 2 MB string limit.
    const size = (d: Discovered) => byteLength(JSON.stringify(d));
    if (items.length > 1 && items.reduce((t, d) => t + size(d), 0) > DEFAULTS.maxJsonParamBytes) {
      const groups: Discovered[][] = [[]];
      let acc = 0;
      for (const d of items) {
        const n = size(d);
        if (acc + n > DEFAULTS.maxJsonParamBytes && groups[groups.length - 1].length) {
          groups.push([]);
          acc = 0;
        }
        groups[groups.length - 1].push(d);
        acc += n;
      }
      const out = { added: 0, requeued: 0 };
      for (const g of groups) {
        const r = await this.upsertDiscovered(g);
        out.added += r.added;
        out.requeued += r.requeued;
      }
      return out;
    }
    const now = nowIso();
    const rows = items.map((d) => ({
      id: d.id,
      url: d.url,
      source: d.source,
      source_id: d.source_id ?? null,
      kind: d.kind,
      category: d.category ?? null,
      title: d.title,
      summary: d.summary ?? null,
      parent_id: d.parent_id ?? null,
      published_on: d.published_on ?? null,
      date_precision: d.date_precision ?? null,
      source_modified: d.source_modified ?? null,
      lang: d.lang ?? null,
    }));
    const json = JSON.stringify(rows);
    const ids = JSON.stringify(rows.map((r) => r.id));
    const before = await this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = j.value)) AS fresh,
           (SELECT COUNT(*) FROM documents WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'pending') AS pending_before`,
      )
      .bind(ids)
      .first<{ fresh: number; pending_before: number }>();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO documents (id, url, source, source_id, kind, category, title, summary, parent_id,
             published_on, date_precision, source_modified, lang, first_seen, last_seen, status)
           SELECT j.value->>'id', j.value->>'url', j.value->>'source', j.value->>'source_id', j.value->>'kind',
             j.value->>'category', j.value->>'title', j.value->>'summary', j.value->>'parent_id',
             j.value->>'published_on', j.value->>'date_precision', j.value->>'source_modified',
             COALESCE(j.value->>'lang', 'fr'), ?2, ?2, 'pending'
           FROM json_each(?1) j WHERE true
           ON CONFLICT(id) DO UPDATE SET
             -- One URL can be found by several sources (a notice PDF is also linked from the
             -- "Avis publics" page). The higher-priority kind wins (KIND_PRIORITY) and is never
             -- downgraded: an upgrade takes the new source's kind, source and parent; a
             -- lower-priority sighting only refreshes last_seen.
             kind = CASE WHEN ${UP} THEN excluded.kind ELSE documents.kind END,
             source = CASE WHEN ${UP} THEN excluded.source ELSE documents.source END,
             source_id = CASE WHEN ${UP} THEN excluded.source_id ELSE documents.source_id END,
             -- A coded council document keeps the readable title derived at index time
             -- ("… [CODE]") instead of falling back to the bare code on every re-discovery.
             title = CASE WHEN ${DOWN} THEN documents.title
               WHEN substr(documents.title, -(length(excluded.title) + 2)) = '[' || excluded.title || ']'
               THEN documents.title ELSE excluded.title END,
             -- The page that most recently links an attachment owns it (orphan check).
             parent_id = CASE WHEN ${UP} THEN excluded.parent_id WHEN ${DOWN} THEN documents.parent_id
               ELSE COALESCE(excluded.parent_id, documents.parent_id) END,
             summary = CASE WHEN ${DOWN} THEN COALESCE(documents.summary, excluded.summary) ELSE COALESCE(excluded.summary, documents.summary) END,
             category = CASE WHEN ${DOWN} THEN COALESCE(documents.category, excluded.category) ELSE COALESCE(excluded.category, documents.category) END,
             published_on = CASE WHEN ${DOWN} THEN COALESCE(documents.published_on, excluded.published_on) ELSE COALESCE(excluded.published_on, documents.published_on) END,
             date_precision = CASE WHEN ${DOWN} THEN COALESCE(documents.date_precision, excluded.date_precision) ELSE COALESCE(excluded.date_precision, documents.date_precision) END,
             last_seen = excluded.last_seen,
             -- A section is only re-discovered when its parent is re-split (new version or
             -- /admin/requeue): one that failed for good gets another chance then.
             -- An indexed document whose kind is upgraded is indexed again, so its vectors
             -- carry the new kind (the kind filter of vector search reads them).
             attempts = CASE WHEN ${REQUEUE} THEN 0 ELSE documents.attempts END,
             error = CASE WHEN documents.source = ?3 AND documents.status = 'error' THEN NULL ELSE documents.error END,
             force_reindex = CASE WHEN ${UP} AND documents.status = 'indexed' THEN 1 ELSE documents.force_reindex END,
             status = CASE WHEN ${REQUEUE} THEN 'pending' ELSE documents.status END,
             -- A lower-priority source has its own (or no) modified date: it must not requeue.
             source_modified = CASE WHEN ${DOWN} THEN documents.source_modified ELSE excluded.source_modified END`,
        )
        .bind(json, now, SECTION_SOURCE),
    ]);
    await this.stageTexts(items);
    const after = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM documents WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'pending'`)
      .bind(ids)
      .first<{ n: number }>();
    const fresh = before?.fresh ?? 0;
    return { added: fresh, requeued: Math.max(0, (after?.n ?? 0) - (before?.pending_before ?? 0) - fresh) };
  }

  /**
   * REST bodies go in one plain statement per document, in size-capped batches. Passing
   * them inside the JSON above made D1 re-parse megabytes per field and per row, which
   * tripped "D1 DB is overloaded … within a 10 second window" on real pages (2026-11-15).
   */
  private async stageTexts(items: Discovered[]): Promise<void> {
    const pending = "EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND status = 'pending')";
    const first = `INSERT INTO staged_text (doc_id, text) SELECT ?1, ?2 WHERE ${pending}
       ON CONFLICT(doc_id) DO UPDATE SET text = excluded.text`;
    const clear = `DELETE FROM staged_text_parts WHERE doc_id = ?1 AND ${pending}`;
    const more = `INSERT INTO staged_text_parts (doc_id, part, text) SELECT ?1, ?2, ?3 WHERE ${pending}`;
    let batch: D1PreparedStatement[] = [];
    let bytes = 0;
    const add = async (st: D1PreparedStatement, n: number) => {
      if (batch.length && bytes + n > DEFAULTS.maxJsonParamBytes) {
        await this.db.batch(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(st);
      bytes += n;
    };
    for (const d of items) {
      if (!d.staged_text) continue;
      // A body can be bigger than one D1 row (2 MB): the rest goes in numbered parts.
      const parts = textParts(d.staged_text, STAGED_PART_CHARS);
      await add(this.db.prepare(first).bind(d.id, parts[0]), byteLength(parts[0]));
      await add(this.db.prepare(clear).bind(d.id), 0);
      for (let i = 1; i < parts.length; i++) await add(this.db.prepare(more).bind(d.id, i, parts[i]), byteLength(parts[i]));
    }
    if (batch.length) await this.db.batch(batch);
  }

  /**
   * The next documents to index. Recently published ones come first (published_on within
   * RECENT_DAYS of `now`, newest first), so a new notice or release never waits behind the
   * first-time backlog; then the rest by KIND_PRIORITY, newest first.
   */
  async pending(limit: number, now = new Date()): Promise<DocRow[]> {
    const recentFrom = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const r = await this.db
      .prepare(
        `SELECT * FROM documents WHERE status = 'pending'
         ORDER BY CASE WHEN published_on >= ?2 THEN 0 ELSE 1 END,
           CASE WHEN published_on >= ?2 THEN published_on END DESC,
           ${kindRank("kind")}, published_on DESC LIMIT ?1`,
      )
      .bind(limit, recentFrom)
      .all<DocRow>();
    return r.results;
  }

  async stagedText(id: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT text FROM staged_text WHERE doc_id = ?").bind(id).first<{ text: string }>();
    if (!r) return null;
    const more = await this.db.prepare("SELECT text FROM staged_text_parts WHERE doc_id = ? ORDER BY part").bind(id).all<{ text: string }>();
    return r.text + more.results.map((p) => p.text).join("");
  }

  /** Statements that drop a document's staged text (all its parts). */
  private unstage(id: string): D1PreparedStatement[] {
    return [
      this.db.prepare("DELETE FROM staged_text WHERE doc_id = ?").bind(id),
      this.db.prepare("DELETE FROM staged_text_parts WHERE doc_id = ?").bind(id),
    ];
  }

  async counts(): Promise<Record<string, number>> {
    const r = await this.db.prepare("SELECT status, COUNT(*) AS n FROM documents GROUP BY status").all<{ status: string; n: number }>();
    const out: Record<string, number> = {};
    for (const row of r.results) out[row.status] = row.n;
    const c = await this.db.prepare("SELECT COUNT(*) AS n FROM chunks").first<{ n: number }>();
    out.chunks = c?.n ?? 0;
    return out;
  }

  // ---------- indexing results ----------
  async saveIndexed(
    doc: DocRow,
    text: string,
    chunks: string[],
    hash: string,
    runId: string,
    /** logChange false: the text changed only in its title line, so no "updated" row. */
    extra: { title?: string; logChange?: boolean } = {},
  ): Promise<void> {
    const now = nowIso();
    const stmts = [this.db.prepare("DELETE FROM chunks WHERE doc_id = ?").bind(doc.id)];
    // Chunks go in groups of 100 (~140 KB per JSON parameter); one batch = one D1 query.
    for (let i = 0; i < chunks.length; i += 100) {
      const json = JSON.stringify(chunks.slice(i, i + 100).map((t, k) => ({ id: `${doc.id}-${i + k}`, seq: i + k, text: t })));
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO chunks (id, doc_id, seq, text)
             SELECT j.value->>'id', ?2, j.value->>'seq', j.value->>'text' FROM json_each(?1) j`,
          )
          .bind(json, doc.id),
      );
    }
    stmts.push(
      this.db
        .prepare("INSERT INTO document_text (doc_id, text) VALUES (?, ?) ON CONFLICT(doc_id) DO UPDATE SET text = excluded.text")
        .bind(doc.id, text),
      ...this.unstage(doc.id),
      this.db
        .prepare(
          `UPDATE documents SET status = 'indexed', error = NULL, attempts = 0, content_hash = ?, text_length = ?,
             chunk_count = ?, indexed_at = ?, force_reindex = 0, title = COALESCE(?, title) WHERE id = ?`,
        )
        .bind(hash, text.length, chunks.length, now, extra.title ?? null, doc.id),
    );
    if (hash !== doc.content_hash && doc.source !== SECTION_SOURCE && extra.logChange !== false) stmts.push(this.changeStmt(runId, doc, doc.content_hash ? "updated" : "added", doc.content_hash, hash, extra.title));
    await this.db.batch(stmts);
  }

  /** Text unchanged since last index: just mark it indexed again. */
  async markUnchanged(doc: DocRow, title?: string): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("UPDATE documents SET status = 'indexed', attempts = 0, error = NULL, title = COALESCE(?, title) WHERE id = ?")
        .bind(title ?? null, doc.id),
      ...this.unstage(doc.id),
    ]);
  }

  /** gone / empty / too_large: drop chunks + text; log a removal if it was searchable. */
  async markDead(doc: DocRow, status: "gone" | "empty" | "too_large", runId: string, error?: string): Promise<void> {
    const stmts = [
      this.db.prepare("DELETE FROM chunks WHERE doc_id = ?").bind(doc.id),
      this.db.prepare("DELETE FROM document_text WHERE doc_id = ?").bind(doc.id),
      ...this.unstage(doc.id),
      this.db
        .prepare("UPDATE documents SET status = ?, error = ?, chunk_count = 0, content_hash = NULL, force_reindex = 0 WHERE id = ?")
        .bind(status, error ?? null, doc.id),
    ];
    if (doc.content_hash && doc.source !== SECTION_SOURCE) stmts.push(this.changeStmt(runId, doc, "removed", doc.content_hash, null));
    await this.db.batch(stmts);
  }

  /** Admin: put one document back in the queue (e.g. a long PDF indexed truncated before sections existed). */
  // A section has nothing to fetch: its text is staged when its parent is split. Requeuing one
  // indexes it again from its staged text (still there if it never got indexed) or from the text
  // it was indexed from (no request); a section with neither requeues its parent instead, whose
  // re-split re-stages it (`requeued_as` says which happened). `status` stays the asked document's.
  async requeue(idOrUrl: string): Promise<(DocRow & { requeued_as?: "section_text" | "parent"; section_id?: string; parent?: DocRow }) | null> {
    const asked = await this.getDoc(idOrUrl);
    if (!asked) return null;
    const pend = (id: string) => this.db.prepare("UPDATE documents SET status = 'pending', attempts = 0, error = NULL, force_reindex = 1 WHERE id = ?").bind(id);
    if (asked.source !== SECTION_SOURCE) {
      await pend(asked.id).run();
      return asked;
    }
    if (await this.db.prepare("SELECT 1 AS x FROM staged_text WHERE doc_id = ?").bind(asked.id).first()) {
      await pend(asked.id).run();
      return { ...asked, requeued_as: "section_text" };
    }
    if (await this.db.prepare("SELECT 1 AS x FROM document_text WHERE doc_id = ?").bind(asked.id).first()) {
      await this.db.batch([
        pend(asked.id),
        ...this.unstage(asked.id),
        this.db.prepare("INSERT INTO staged_text (doc_id, text) SELECT doc_id, text FROM document_text WHERE doc_id = ?").bind(asked.id),
      ]);
      return { ...asked, requeued_as: "section_text" };
    }
    const parent = asked.parent_id ? await this.getDoc(asked.parent_id) : null;
    if (!parent) return null;
    await pend(parent.id).run();
    return { ...asked, requeued_as: "parent", section_id: asked.id, parent };
  }

  async markFailed(doc: DocRow, error: string, maxAttempts: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE documents SET attempts = attempts + 1, error = ?,
           status = CASE WHEN attempts + 1 >= ? THEN 'error' ELSE status END WHERE id = ?`,
      )
      .bind(error.slice(0, 500), maxAttempts, doc.id)
      .run();
  }

  private changeStmt(runId: string, doc: DocRow, change: string, oldHash: string | null, newHash: string | null, title?: string) {
    return this.db
      .prepare(
        `INSERT INTO changes (at, run_id, doc_id, change, kind, title, url, old_hash, new_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(nowIso(), runId, doc.id, change, doc.kind, title ?? doc.title, doc.url, oldHash, newHash);
  }

  // ---------- sweep (removals) ----------
  async liveIdsBySource(source: string): Promise<{ id: string; source_id: string | null; url: string }[]> {
    const r = await this.db
      .prepare("SELECT id, source_id, url FROM documents WHERE source = ? AND status <> 'gone'")
      .bind(source)
      .all<{ id: string; source_id: string | null; url: string }>();
    return r.results;
  }

  /** Throws when the documents table can't be read, so an empty answer is never a hidden DB failure. */
  async probeDocuments(): Promise<void> {
    await this.db.prepare("SELECT 1 FROM documents LIMIT 1").first();
  }

  async docsByIds(ids: string[]): Promise<DocRow[]> {
    if (!ids.length) return [];
    const r = await this.db
      .prepare("SELECT * FROM documents WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids))
      .all<DocRow>();
    return r.results;
  }

  async childrenOf(parentIds: string[]): Promise<DocRow[]> {
    if (!parentIds.length) return [];
    const r = await this.db
      .prepare("SELECT * FROM documents WHERE parent_id IN (SELECT value FROM json_each(?)) AND status <> 'gone'")
      .bind(JSON.stringify(parentIds))
      .all<DocRow>();
    return r.results;
  }

  // ---------- reads for the tools ----------
  async getDoc(idOrUrl: string): Promise<DocRow | null> {
    return this.db
      .prepare("SELECT * FROM documents WHERE id = ?1 OR url = ?1 OR url = ?2 LIMIT 1")
      .bind(idOrUrl, idOrUrl.endsWith("/") ? idOrUrl.slice(0, -1) : `${idOrUrl}/`)
      .first<DocRow>();
  }

  /** Completion: ids of indexed documents starting with a hex prefix. */
  async idsByPrefix(prefix: string, limit = 20): Promise<string[]> {
    const p = prefix.toLowerCase();
    if (!/^[0-9a-f]*$/.test(p)) return [];
    const r = await this.db
      .prepare("SELECT id FROM documents WHERE status = 'indexed' AND id LIKE ?1 || '%' ORDER BY id LIMIT ?2")
      .bind(p, limit)
      .all<{ id: string }>();
    return r.results.map((x) => x.id);
  }

  /** Completion: URLs of indexed documents whose title or URL contains the text, newest first. */
  async urlsMatching(text: string, limit = 20): Promise<string[]> {
    const t = text.trim().slice(0, 200).replace(/[\\%_]/g, (c) => `\\${c}`);
    const r = await this.db
      .prepare(
        "SELECT url FROM documents WHERE status = 'indexed' AND (title LIKE '%' || ?1 || '%' ESCAPE '\\' OR url LIKE '%' || ?1 || '%' ESCAPE '\\') ORDER BY published_on DESC LIMIT ?2",
      )
      .bind(t, limit)
      .all<{ url: string }>();
    return r.results.map((x) => x.url);
  }

  /**
   * Documents (any status but gone) whose title or URL is LIKE one of `patterns`, e.g.
   * "%L-13022%". Used to find exact identifiers; callers re-check matches with a regex.
   * Only a few columns, so the limit can be high: "%CDU-1%" also matches its 75 amendments
   * (CDU-1-10...), and the exact title must not be cut off by them.
   */
  async docsTitleOrUrlLike(patterns: string[], limit = 2000): Promise<TitleRow[]> {
    if (!patterns.length) return [];
    const r = await this.db
      .prepare(
        `SELECT id, url, title, status, kind, chunk_count FROM documents
         WHERE status <> 'gone' AND EXISTS (SELECT 1 FROM json_each(?1) p WHERE title LIKE p.value OR url LIKE p.value)
         ORDER BY published_on DESC LIMIT ?2`,
      )
      .bind(JSON.stringify(patterns), limit)
      .all<TitleRow>();
    return r.results;
  }

  /**
   * Which of `words` (folded, letters and digits only) occur in the indexed text, from the FTS
   * index itself (no extra table). Used to tell a French query from an English one. A failure
   * gives an empty set (the query is then not checked), never an error for the search.
   */
  async knownWords(words: string[]): Promise<Set<string>> {
    const safe = words.filter((w) => /^[\p{L}\p{N}]+$/u.test(w)).slice(0, 20);
    if (!safe.length) return new Set();
    try {
      const r = await this.db
        .prepare(
          `SELECT j.value AS w FROM json_each(?1) j
           WHERE EXISTS (SELECT 1 FROM chunks_fts WHERE chunks_fts MATCH '"' || j.value || '"')`,
        )
        .bind(JSON.stringify(safe))
        .all<{ w: string }>();
      return new Set(r.results.map((x) => x.w));
    } catch (e) {
      console.error("knownWords failed", e instanceof Error ? e.name : "error");
      return new Set();
    }
  }

  async getText(id: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT text FROM document_text WHERE doc_id = ?").bind(id).first<{ text: string }>();
    return r?.text ?? null;
  }

  async chunkTexts(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const r = await this.db
      .prepare("SELECT id, text FROM chunks WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids))
      .all<{ id: string; text: string }>();
    for (const row of r.results) out.set(row.id, row.text);
    return out;
  }

  /** FTS5 keyword search; returns chunk ids in rank order. */
  async keywordSearch(match: string, limit: number): Promise<{ id: string; doc_id: string }[]> {
    const r = await this.db
      .prepare(
        `SELECT c.id, c.doc_id FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid
         WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?`,
      )
      .bind(match, limit)
      .all<{ id: string; doc_id: string }>();
    return r.results;
  }

  async listUpdates(opts: { since: string; kinds: Kind[]; limit: number; offset: number }): Promise<{ rows: DocRow[]; total: number }> {
    const where = `status = 'indexed' AND source <> '${SECTION_SOURCE}' AND kind IN (SELECT value FROM json_each(?1))
      AND published_on IS NOT NULL
      AND (published_on >= ?2 OR (date_precision = 'month' AND substr(published_on, 1, 7) >= substr(?2, 1, 7)))`;
    const kinds = JSON.stringify(opts.kinds);
    const total = await this.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE ${where}`).bind(kinds, opts.since).first<{ n: number }>();
    const r = await this.db
      .prepare(`SELECT * FROM documents WHERE ${where} ORDER BY published_on DESC, title LIMIT ?3 OFFSET ?4`)
      .bind(kinds, opts.since, opts.limit, opts.offset)
      .all<DocRow>();
    return { rows: r.results, total: total?.n ?? 0 };
  }

  async recentChanges(opts: { since: string; kinds?: Kind[]; change?: string; limit: number }) {
    const r = await this.db
      .prepare(
        `SELECT seq, at, doc_id, change, kind, title, url FROM changes
         WHERE at >= ?1 AND (?2 IS NULL OR kind IN (SELECT value FROM json_each(?2)))
           AND (?3 IS NULL OR change = ?3)
         ORDER BY seq DESC LIMIT ?4`,
      )
      .bind(opts.since, opts.kinds ? JSON.stringify(opts.kinds) : null, opts.change ?? null, opts.limit)
      .all<{ seq: number; at: string; doc_id: string; change: string; kind: Kind; title: string; url: string }>();
    return r.results;
  }

  async startRun(id: string, trigger: string) {
    await this.db.prepare("INSERT INTO runs (id, started_at, trigger) VALUES (?, ?, ?)").bind(id, nowIso(), trigger).run();
  }
  async finishRun(id: string, report: unknown) {
    await this.db.prepare("UPDATE runs SET finished_at = ?, report = ? WHERE id = ?").bind(nowIso(), JSON.stringify(report), id).run();
  }
  async lastRuns(n: number) {
    const r = await this.db.prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?").bind(n).all<{ id: string; started_at: string; finished_at: string | null; trigger: string; report: string | null }>();
    return r.results;
  }
}
