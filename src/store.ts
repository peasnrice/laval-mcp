import { DEFAULTS, KIND_PRIORITY, type Kind } from "./config";

const byteLength = (s: string) => new TextEncoder().encode(s).length;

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
}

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
  /** Text already in hand (REST content); null = must be fetched. */
  staged_text?: string | null;
}

const nowIso = () => new Date().toISOString();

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
             published_on, date_precision, source_modified, first_seen, last_seen, status)
           SELECT j.value->>'id', j.value->>'url', j.value->>'source', j.value->>'source_id', j.value->>'kind',
             j.value->>'category', j.value->>'title', j.value->>'summary', j.value->>'parent_id',
             j.value->>'published_on', j.value->>'date_precision', j.value->>'source_modified', ?2, ?2, 'pending'
           FROM json_each(?1) j WHERE true
           ON CONFLICT(id) DO UPDATE SET
             -- A coded council document keeps the readable title derived at index time
             -- ("… [CODE]") instead of falling back to the bare code on every re-discovery.
             title = CASE WHEN substr(documents.title, -(length(excluded.title) + 2)) = '[' || excluded.title || ']'
               THEN documents.title ELSE excluded.title END,
             -- The page that most recently links an attachment owns it (orphan check).
             parent_id = COALESCE(excluded.parent_id, documents.parent_id),
             summary = COALESCE(excluded.summary, documents.summary),
             category = COALESCE(excluded.category, documents.category),
             published_on = COALESCE(excluded.published_on, documents.published_on),
             date_precision = COALESCE(excluded.date_precision, documents.date_precision),
             last_seen = excluded.last_seen,
             attempts = CASE WHEN documents.status = 'gone'
               OR (documents.source_modified IS NOT excluded.source_modified AND documents.status <> 'pending')
               THEN 0 ELSE documents.attempts END,
             status = CASE WHEN documents.status = 'gone'
               OR (documents.source_modified IS NOT excluded.source_modified AND documents.status <> 'pending')
               THEN 'pending' ELSE documents.status END,
             source_modified = excluded.source_modified`,
        )
        .bind(json, now),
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
    const sql = `INSERT INTO staged_text (doc_id, text)
       SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND status = 'pending')
       ON CONFLICT(doc_id) DO UPDATE SET text = excluded.text`;
    let batch: D1PreparedStatement[] = [];
    let bytes = 0;
    for (const d of items) {
      if (!d.staged_text) continue;
      const n = byteLength(d.staged_text);
      if (batch.length && bytes + n > DEFAULTS.maxJsonParamBytes) {
        await this.db.batch(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(this.db.prepare(sql).bind(d.id, d.staged_text));
      bytes += n;
    }
    if (batch.length) await this.db.batch(batch);
  }

  async pending(limit: number): Promise<DocRow[]> {
    const order = KIND_PRIORITY.map((k, i) => `WHEN '${k}' THEN ${i}`).join(" ");
    const r = await this.db
      .prepare(
        `SELECT * FROM documents WHERE status = 'pending'
         ORDER BY CASE kind ${order} ELSE 99 END, published_on DESC LIMIT ?`,
      )
      .bind(limit)
      .all<DocRow>();
    return r.results;
  }

  async stagedText(id: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT text FROM staged_text WHERE doc_id = ?").bind(id).first<{ text: string }>();
    return r?.text ?? null;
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
    extra: { title?: string } = {},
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
      this.db.prepare("DELETE FROM staged_text WHERE doc_id = ?").bind(doc.id),
      this.db
        .prepare(
          `UPDATE documents SET status = 'indexed', error = NULL, attempts = 0, content_hash = ?, text_length = ?,
             chunk_count = ?, indexed_at = ?, title = COALESCE(?, title) WHERE id = ?`,
        )
        .bind(hash, text.length, chunks.length, now, extra.title ?? null, doc.id),
    );
    if (hash !== doc.content_hash) stmts.push(this.changeStmt(runId, doc, doc.content_hash ? "updated" : "added", doc.content_hash, hash, extra.title));
    await this.db.batch(stmts);
  }

  /** Text unchanged since last index: just mark it indexed again. */
  async markUnchanged(doc: DocRow, title?: string): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("UPDATE documents SET status = 'indexed', attempts = 0, error = NULL, title = COALESCE(?, title) WHERE id = ?")
        .bind(title ?? null, doc.id),
      this.db.prepare("DELETE FROM staged_text WHERE doc_id = ?").bind(doc.id),
    ]);
  }

  /** gone / empty / too_large: drop chunks + text; log a removal if it was searchable. */
  async markDead(doc: DocRow, status: "gone" | "empty" | "too_large", runId: string, error?: string): Promise<void> {
    const stmts = [
      this.db.prepare("DELETE FROM chunks WHERE doc_id = ?").bind(doc.id),
      this.db.prepare("DELETE FROM document_text WHERE doc_id = ?").bind(doc.id),
      this.db.prepare("DELETE FROM staged_text WHERE doc_id = ?").bind(doc.id),
      this.db
        .prepare("UPDATE documents SET status = ?, error = ?, chunk_count = 0, content_hash = NULL WHERE id = ?")
        .bind(status, error ?? null, doc.id),
    ];
    if (doc.content_hash) stmts.push(this.changeStmt(runId, doc, "removed", doc.content_hash, null));
    await this.db.batch(stmts);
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
    const where = `status = 'indexed' AND kind IN (SELECT value FROM json_each(?1))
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
