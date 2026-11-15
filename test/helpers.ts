import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Env } from "../src/env";
import type { FetchResult, Fetcher } from "../src/fetcher";
import { BudgetExhausted } from "../src/fetcher";

export const FIXTURES = join(import.meta.dirname, "fixtures");
export const fixture = (name: string) => readFileSync(join(FIXTURES, name));
export const fixtureText = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

// ---------- D1 on node:sqlite ----------

type Val = string | number | null | bigint | Uint8Array;
const conv = (v: unknown): Val => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as Val));

class FakeStmt {
  constructor(private db: DatabaseSync, private sql: string, private args: unknown[] = []) {}
  bind(...args: unknown[]) {
    return new FakeStmt(this.db, this.sql, args);
  }
  private prep() {
    return this.db.prepare(this.sql);
  }
  async all<T>() {
    return { results: this.prep().all(...this.args.map(conv)) as T[], success: true, meta: {} };
  }
  async first<T>(col?: string) {
    const row = this.prep().get(...this.args.map(conv)) as any;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async run() {
    const r = this.prep().run(...this.args.map(conv));
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  runSync() {
    return this.prep().run(...this.args.map(conv));
  }
}

export function fakeD1(): D1Database & { raw: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(fixtureTextFromRoot("migrations/0001_init.sql"));
  db.exec(fixtureTextFromRoot("migrations/0002_opendata.sql"));
  db.exec(fixtureTextFromRoot("migrations/0003_neighbourhood.sql"));
  return {
    raw: db,
    prepare: (sql: string) => new FakeStmt(db, sql),
    async batch(stmts: FakeStmt[]) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => s.runSync());
        db.exec("COMMIT");
        return out.map((r) => ({ success: true, results: [], meta: { changes: Number(r.changes) } }));
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as any;
}

function fixtureTextFromRoot(p: string) {
  return readFileSync(join(import.meta.dirname, "..", p), "utf8");
}

// ---------- Vectorize (in-memory cosine) ----------

export function fakeVectorize() {
  const vecs = new Map<string, { values: number[]; metadata: Record<string, any> }>();
  const match = (md: Record<string, any>, filter?: Record<string, any>) => {
    if (!filter) return true;
    return Object.entries(filter).every(([k, cond]) => {
      const v = md[k];
      if (cond && typeof cond === "object") {
        if ("$in" in cond) return cond.$in.includes(v);
        if ("$gte" in cond && !(v >= cond.$gte)) return false;
        if ("$lte" in cond && !(v <= cond.$lte)) return false;
        if ("$eq" in cond) return v === cond.$eq;
        return true;
      }
      return v === cond;
    });
  };
  const cos = (a: number[], b: number[]) => {
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) (d += a[i] * b[i]), (na += a[i] * a[i]), (nb += b[i] * b[i]);
    return na && nb ? d / Math.sqrt(na * nb) : 0;
  };
  return {
    vecs,
    async upsert(items: { id: string; values: number[]; metadata: any }[]) {
      for (const it of items) vecs.set(it.id, { values: it.values, metadata: it.metadata });
      return { mutationId: "x" };
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) vecs.delete(id);
      return { mutationId: "x" };
    },
    async query(v: number[], opts: { topK: number; filter?: any }) {
      const matches = [...vecs.entries()]
        .filter(([, e]) => match(e.metadata, opts.filter))
        .map(([id, e]) => ({ id, score: cos(v, e.values) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.topK);
      return { matches, count: matches.length };
    },
  };
}

// ---------- Workers AI: hashed bag-of-words "embeddings" ----------

export function hashEmbed(text: string, dims = 1024): number[] {
  const v = new Array(dims).fill(0);
  const words = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
  for (const w of words) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[Math.abs(h) % dims] += 1;
  }
  return v;
}

export function fakeAI(opts: { failEmbeddings?: boolean } = {}) {
  return {
    calls: 0,
    async run(_model: string, input: { text: string[] }) {
      this.calls++;
      if (opts.failEmbeddings) throw new Error("AI down");
      return { data: input.text.map((t) => hashEmbed(t)), shape: [input.text.length, 1024] };
    },
    // Force the unpdf fallback path offline.
    async toMarkdown() {
      return [{ name: "x", format: "error", error: "offline" }];
    },
  };
}

// ---------- Fake laval.ca ----------

export interface FakeWpItem {
  id: number;
  link: string;
  title: { rendered: string };
  date: string;
  modified: string;
  content?: { rendered: string };
}

export class FakeSite implements Fetcher {
  requests = 0;
  log: string[] = [];
  wp: Record<string, FakeWpItem[]> = {};
  noticesHtml = fixtureText("notices-page1.html");
  blockNext = false;
  /** Return HTTP 502 for a WordPress listing page when this says so (heavy pages on the real site). */
  failListing?: (type: string, perPage: number, slice: FakeWpItem[]) => boolean | "timeout";
  budget = Infinity;
  pdf = fixture("registry-142802.pdf");
  pageHtml = fixtureText("press-release-page.html");

  constructor() {
    this.wp["press-release"] = JSON.parse(fixtureText("wp-press-release.json"));
    this.wp["regulation"] = JSON.parse(fixtureText("wp-regulation.json"));
    this.wp["registry-document"] = JSON.parse(fixtureText("wp-registry-document.json"));
    this.wp["pages"] = [
      {
        id: 9001,
        link: "https://www.laval.ca/environnement/collectes/collecte-feuilles/",
        title: { rendered: "Collecte des feuilles mortes" },
        date: "2026-09-15T10:00:00",
        modified: "2026-10-01T10:00:00",
        content: { rendered: "<h2>Quand?</h2><p>La collecte des feuilles mortes a lieu chaque lundi d&rsquo;octobre et de novembre. Déposez vos sacs en papier en bordure de rue avant 7 h.</p>" },
      },
    ];
  }

  async get(url: string): Promise<FetchResult> {
    if (this.requests >= this.budget) throw new BudgetExhausted();
    this.requests++;
    this.log.push(url);
    const u = new URL(url);
    const ok = (body: string | Buffer, contentType: string, status = 200): FetchResult => {
      const buf = typeof body === "string" ? Buffer.from(body) : body;
      return { url, status, contentType, body: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer };
    };
    if (this.blockNext) {
      const { BlockedError } = await import("../src/fetcher");
      throw new BlockedError("bot check", url);
    }
    if (u.pathname === "/robots.txt") return ok(fixtureText("robots.txt"), "text/plain");
    const wp = /^\/wp-json\/wp\/v2\/([a-z-]+)$/.exec(u.pathname);
    if (wp) {
      let items = [...(this.wp[wp[1]] ?? [])];
      const after = u.searchParams.get("modified_after");
      if (after) items = items.filter((i) => i.modified > after);
      const orderby = u.searchParams.get("orderby");
      items.sort((a, b) => (orderby === "id" ? a.id - b.id : a.modified.localeCompare(b.modified)));
      const per = Number(u.searchParams.get("per_page") || 10);
      const page = Number(u.searchParams.get("page") || 1);
      const slice = items.slice((page - 1) * per, page * per);
      if (page > 1 && !slice.length) return ok(JSON.stringify({ code: "rest_post_invalid_page_number" }), "application/json", 400);
      const fail = this.failListing?.(wp[1], per, slice);
      if (fail === "timeout") {
        const { BlockedError } = await import("../src/fetcher");
        throw new BlockedError("unreachable (timeout)", url);
      }
      if (fail) return ok("<html>502 Bad Gateway</html>", "text/html", 502);
      const fields = u.searchParams.get("_fields");
      const out = fields === "id" ? slice.map((i) => ({ id: i.id })) : slice;
      return ok(JSON.stringify(out), "application/json");
    }
    if (u.pathname === "/organisation-municipale/avis-publics-memoires/avis-publics/") {
      const page = Number(u.searchParams.get("findstr[page]") || 1);
      return ok(page === 1 ? this.noticesHtml : "<html><main></main></html>", "text/html");
    }
    if (u.pathname.endsWith(".pdf") || u.pathname.startsWith("/documents/")) return ok(this.pdf, "application/pdf");
    if (u.pathname.includes("/reglements-permis/")) return ok(this.pageHtml, "text/html");
    return ok("not found", "text/html", 404);
  }
}

export function makeEnv(overrides: Partial<Env> & { ai?: ReturnType<typeof fakeAI> } = {}) {
  const vectorize = fakeVectorize();
  const ai = overrides.ai ?? fakeAI();
  const env = {
    DB: fakeD1(),
    VECTORIZE: vectorize as unknown as VectorizeIndex,
    AI: ai as unknown as Ai,
    FETCH_MODE: "brightdata",
    BRIGHT_DATA_API_KEY: "test",
    ADMIN_TOKEN: "secret",
    SWEEP_DAYS: "0",
    ...overrides,
  } as Env;
  return { env, vectorize, ai };
}
