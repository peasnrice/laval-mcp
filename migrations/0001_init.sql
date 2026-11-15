CREATE TABLE documents (
  id TEXT PRIMARY KEY,               -- 16 hex chars of sha-256(url)
  url TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,              -- wp:<type> | notices | attachment
  source_id TEXT,                    -- WordPress post id, when any
  kind TEXT NOT NULL,
  category TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  lang TEXT NOT NULL DEFAULT 'fr',
  alt_url TEXT,
  parent_id TEXT,
  published_on TEXT,                 -- YYYY-MM-DD
  date_precision TEXT,               -- day | month | year
  source_modified TEXT,              -- WordPress "modified" (site-local time)
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | indexed | empty | error | gone | too_large
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  content_hash TEXT,
  text_length INTEGER,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT
);
CREATE INDEX documents_status ON documents(status, kind, published_on);
CREATE INDEX documents_source ON documents(source, source_id);
CREATE INDEX documents_published ON documents(published_on);

-- Text waiting to be indexed (from the REST API) and the indexed full text.
CREATE TABLE document_text (doc_id TEXT PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE staged_text (doc_id TEXT PRIMARY KEY, text TEXT NOT NULL);

CREATE TABLE chunks (
  id TEXT PRIMARY KEY,               -- <doc_id>-<seq>, also the Vectorize id
  doc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX chunks_doc ON chunks(doc_id);

CREATE VIRTUAL TABLE chunks_fts USING fts5(
  text, content='chunks', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
END;

-- Our own changelog: one row per real change (text hash changed, new, or removed).
CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  run_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  change TEXT NOT NULL,              -- added | updated | removed
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  old_hash TEXT,
  new_hash TEXT
);
CREATE INDEX changes_at ON changes(at);
CREATE INDEX changes_doc ON changes(doc_id);

-- One row per crawl run.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  trigger TEXT NOT NULL,             -- cron | admin
  report TEXT                        -- JSON
);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
