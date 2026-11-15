// Importer for the City of Laval's open data on Données Québec (CC-BY 4.0).
// It contacts www.donneesquebec.ca only, through an injected fetcher (never global
// fetch, never laval.ca, never Bright Data). Each dataset loads into a new `version`
// and becomes visible in one meta write once complete; one failing dataset doesn't
// stop the others. Only error names are logged.

import { DATASETS, DATASET_IDS, OPENDATA, OPENDATA_HOST, packageShowUrl, userAgent, type DatasetId } from "./config";
import { streetKey } from "./address";
import { csvRecords } from "./csv";
import { logErrorName, type Env } from "./env";
import { bboxOf, parseWkt, type Bbox, type Pt } from "./geo";
import { BatchWriter, JsonRowWriter, LAYER_OF, OdStore, type DatasetState, type DatasetStatus, type Layer } from "./odstore";

/** Injected HTTP client (Workers: `(u, i) => fetch(u, i)`; tests: a stub). */
export type OdFetch = (url: string, init?: RequestInit) => Promise<Response>;

export class HostNotAllowedError extends Error {
  override name = "HostNotAllowedError";
}
export class HttpStatusError extends Error {
  override name = "HttpStatusError";
  constructor(public status: number) {
    super(`HTTP ${status}`);
  }
}
export class TooManyRedirectsError extends Error {
  override name = "TooManyRedirectsError";
}
export class SchemaError extends Error {
  override name = "SchemaError";
}
export class EmptyDatasetError extends Error {
  override name = "EmptyDatasetError";
}
export class CoordinateSystemError extends Error {
  override name = "CoordinateSystemError";
}

/** Throws unless the URL is https://www.donneesquebec.ca/… (default port, no credentials). */
export function assertAllowedUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HostNotAllowedError("invalid URL");
  }
  if (u.protocol !== "https:" || u.hostname !== OPENDATA_HOST || u.port !== "" || u.username || u.password) {
    throw new HostNotAllowedError("host not allowed");
  }
  return u;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * GET through the injected fetcher, following redirects by hand so that every hop is
 * checked against the allow-list (a redirect to any other host is refused).
 */
export async function safeFetch(fetcher: OdFetch, url: string, opts: { timeoutMs: number; accept?: string; userAgent?: string }): Promise<Response> {
  let current = assertAllowedUrl(url);
  for (let hop = 0; hop <= OPENDATA.maxRedirects; hop++) {
    const res = await fetcher(current.href, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { "User-Agent": opts.userAgent ?? userAgent(), Accept: opts.accept ?? "*/*" },
    });
    if (REDIRECTS.has(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new HttpStatusError(res.status);
      current = assertAllowedUrl(new URL(loc, current).href);
      continue;
    }
    // Belt and braces: a client that followed redirects anyway must have stayed on the host.
    if (res.url) assertAllowedUrl(res.url);
    return res;
  }
  throw new TooManyRedirectsError("too many redirects");
}

// ---------- CKAN ----------

export interface CkanResource {
  url?: string;
  format?: string;
  name?: string;
  last_modified?: string | null;
  metadata_modified?: string | null;
}
export interface CkanPackage {
  name: string;
  title?: string;
  metadata_modified?: string;
  resources?: CkanResource[];
}

/** The package's CSV resource and the timestamp that says whether it changed. */
export function pickCsvResource(pkg: CkanPackage): { url: string; modified: string } {
  const csv = (pkg.resources ?? []).filter((r) => (r.format ?? "").trim().toUpperCase() === "CSV" && r.url);
  const best = csv.find((r) => /\.csv(?:$|\?)/i.test(r.url!)) ?? csv[0];
  if (!best?.url) throw new SchemaError("no CSV resource");
  const modified = best.last_modified || best.metadata_modified || pkg.metadata_modified;
  if (!modified) throw new SchemaError("no modification date");
  return { url: best.url, modified };
}

async function packageShow(fetcher: OdFetch, name: string, ua: string): Promise<CkanPackage> {
  const res = await safeFetch(fetcher, packageShowUrl(name), { timeoutMs: OPENDATA.apiTimeoutMs, accept: "application/json", userAgent: ua });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw new HttpStatusError(res.status);
  }
  const j = (await res.json()) as { success?: boolean; result?: CkanPackage };
  if (!j.success || !j.result) throw new SchemaError("package_show failed");
  return j.result;
}

// ---------- row conversion (pure) ----------

const clean = (s: string | undefined) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t === "" ? null : t;
};
export const toNumber = (s: string | undefined): number | null => {
  const t = (s ?? "").trim().replace(/\s/g, "").replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const toInt = (s: string | undefined) => {
  const n = toNumber(s);
  return n === null ? null : Math.trunc(n);
};

/**
 * Generous bounds around Laval in MTM zone 8 (City Hall: 285689.6, 5045755.9). Values in
 * degrees (WGS84) fall far outside, which is how a change of coordinate system shows up.
 */
export const inLavalMtm8 = (p: Pt) => p[0] > 250_000 && p[0] < 330_000 && p[1] > 5_010_000 && p[1] < 5_090_000;
const bboxInLaval = (b: Bbox) => inLavalMtm8([b.minx, b.miny]) && inLavalMtm8([b.maxx, b.maxy]);

export interface AddressRecord {
  civic: number;
  letter: string;
  street: string;
  street_key: string;
  ex_ville: string;
  x: number;
  y: number;
}

/** geolocalisation-des-adresses row → address, or null (bad row). */
export function addressFromRecord(rec: Record<string, string>): AddressRecord | null {
  const no = (rec.NO_CIVIQUE ?? "").trim().match(/^(\d+)\s*([A-Za-z]?)/);
  const civic = toInt(rec.CIVIQUE) ?? (no ? Number(no[1]) : null);
  const letter = (clean(rec.ALPHA) ?? no?.[2] ?? "").toUpperCase();
  const street = clean(rec.RUE);
  const exVille = clean(rec.EX_VILLE) ?? "";
  if (civic === null || !street) return null;
  let p: Pt | undefined;
  try {
    p = parseWkt(rec.WKT ?? "").points[0];
  } catch {
    return null;
  }
  if (!p) return null;
  return { civic, letter, street, street_key: streetKey(street), ex_ville: exVille, x: p[0], y: p[1] };
}

/** "MM/DD/YYYY HH:MM:SS" (chantiers-routiers) → "YYYY-MM-DDTHH:MM:SS"; null if not that shape. */
export function parseUsDateTime(s: string | undefined): string | null {
  const m = (s ?? "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const pad = (v: string | undefined) => (v ?? "0").padStart(2, "0");
  return `${m[3]}-${pad(m[1])}-${pad(m[2])}T${pad(m[4])}:${pad(m[5])}:${pad(m[6])}`;
}

export interface RoadworkRecord {
  type: string | null;
  status: string | null;
  starts: string | null;
  ends: string | null;
  remark: string | null;
  nature: string | null;
  alert511: string | null;
  circulation: string | null;
  public: string | null;
  obstruction: string | null;
  responsible: string | null;
  location: string | null;
  bbox: Bbox;
  wkt: string;
}

const isAbandoned = (status: string | null) => !!status && status.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().startsWith("abandon");

/** chantiers-routiers row → roadwork to keep, or null (abandoned, ended before `cutoff` YYYY-MM-DD, or no geometry). */
export function roadworkFromRecord(rec: Record<string, string>, cutoff: string): RoadworkRecord | null {
  const status = clean(rec.STATUT);
  if (isAbandoned(status)) return null;
  const ends = parseUsDateTime(rec.DATE_FIN);
  if (ends && ends.slice(0, 10) < cutoff) return null;
  const wkt = (rec.WKT ?? "").trim();
  let bbox: Bbox | null = null;
  try {
    bbox = bboxOf(parseWkt(wkt));
  } catch {
    return null;
  }
  if (!bbox) return null;
  return {
    type: clean(rec.TYPE),
    status,
    starts: parseUsDateTime(rec.DATE_DEBUT),
    ends,
    remark: clean(rec.REMARQUE),
    nature: clean(rec.NATURE_TRAVAUX),
    alert511: clean(rec.ALERTE511),
    circulation: clean(rec.CIRCULATION),
    public: clean(rec.PUBLIQUE),
    obstruction: clean(rec.ENTRAVE),
    responsible: clean(rec.RESPONSABLE),
    location: clean(rec.LOCALISATION),
    bbox,
    wkt,
  };
}

/** "209A Boulevard Curé-Labelle (RO)" → civic 209, letter A, street key, ex-ville code. */
export function parsePermitAddress(s: string | undefined): { civic: number | null; letter: string; street_key: string; code: string | null } {
  let t = (s ?? "").replace(/\s+/g, " ").trim();
  let code: string | null = null;
  const c = t.match(/\s*\(([A-Za-z]{2,3})\)\s*$/);
  if (c) {
    code = c[1].toUpperCase();
    t = t.slice(0, c.index).trim();
  }
  const m = t.match(/^(\d+)\s*([A-Za-z])?\s+(.+)$/);
  // "101e Avenue" alone is a street, not civic 101 + letter E.
  if (m && !(m[2] && /^(rue|avenue|boulevard|chemin|place|terrasse|montée|montee|route|croissant)$/i.test(m[3]))) {
    return { civic: Number(m[1]), letter: (m[2] ?? "").toUpperCase(), street_key: streetKey(m[3]), code };
  }
  return { civic: null, letter: "", street_key: streetKey(t), code };
}

/**
 * permis-de-construction row → the values stored (JSON array order of PERMIT_SQL), or
 * null when issued before `since`. LOTS and ADRESSE_DETAILS are not kept.
 */
export function permitFromRecord(rec: Record<string, string>, since: string): unknown[] | null {
  const issued = clean(rec.DATE_EMISSION)?.slice(0, 10) ?? null;
  if (!issued || !/^\d{4}-\d{2}-\d{2}$/.test(issued) || issued < since) return null;
  const a = parsePermitAddress(rec.ADRESSE);
  return [
    clean(rec.NO_PERMIS),
    clean(rec.TYPE_PERMIS),
    clean(rec.TYPE_PERMIS_DESCR),
    clean(rec.CATEGORIE_BATIMENT),
    clean(rec.TYPE_BATIMENT),
    issued,
    clean(rec.STRUCTURE),
    toNumber(rec.COUT_PERMIS),
    toInt(rec.NOMBRE_ETAGES),
    toInt(rec.NOMBRE_LOGEMENTS),
    toNumber(rec.SUP_CA),
    clean(rec.ENTREPRENEUR),
    clean(rec.ADRESSE),
    clean(rec.OCCUPATION_DEBUT)?.slice(0, 10) ?? null,
    clean(rec.OCCUPATION_FIN)?.slice(0, 10) ?? null,
    clean(rec.EXVILLE_DESCR),
    a.street_key || null,
    a.civic,
    a.letter,
  ];
}

/** Attributes kept for each polygon layer, and its id column. */
export function polygonFromRecord(layer: Layer, rec: Record<string, string>): { id: string; attrs: Record<string, string>; wkt: string } | null {
  const wkt = (rec.WKT ?? "").trim();
  if (!wkt) return null;
  const v = (k: string) => clean(rec[k]) ?? "";
  if (layer === "district") {
    const id = v("NUMERO");
    return id ? { id, attrs: { number: id, name: v("NOM"), councillor: v("CONSEILLER"), phone: v("TEL_CELL"), email: v("COURRIEL") }, wkt } : null;
  }
  if (layer === "sector") {
    const id = v("NO_SECTEUR");
    return id ? { id, attrs: { number: id, name: v("SECTEUR") }, wkt } : null;
  }
  const id = v("TM_ZONE");
  if (!id) return null;
  const attrs: Record<string, string> = {};
  for (const k of Object.keys(rec)) if (k !== "WKT") attrs[k] = v(k);
  return { id, attrs, wkt };
}

const REQUIRED: Record<DatasetId, string[]> = {
  addresses: ["CIVIQUE", "ALPHA", "RUE", "EX_VILLE", "WKT"],
  districts: ["NOM", "NUMERO", "CONSEILLER", "TEL_CELL", "COURRIEL", "WKT"],
  zoning: ["TYPE_MILIE", "TM_ZONE", "WKT"],
  sectors: ["SECTEUR", "NO_SECTEUR", "WKT"],
  roadwork: ["TYPE", "STATUT", "DATE_DEBUT", "DATE_FIN", "ENTRAVE", "CIRCULATION", "RESPONSABLE", "LOCALISATION", "WKT"],
  permits: ["NO_PERMIS", "TYPE_PERMIS_DESCR", "TYPE_BATIMENT", "DATE_EMISSION", "COUT_PERMIS", "NOMBRE_LOGEMENTS", "ADRESSE", "EXVILLE_DESCR"],
};

export function checkColumns(ds: DatasetId, rec: Record<string, string>) {
  const missing = REQUIRED[ds].filter((c) => !(c in rec));
  if (missing.length) throw new SchemaError(`missing columns: ${missing.join(", ")}`);
}

// ---------- loaders ----------

const ADDRESS_SQL = `INSERT INTO od_addresses (version, civic, letter, street, street_key, ex_ville, x, y)
  SELECT ?2, j.value->>0, j.value->>1, j.value->>2, j.value->>3, j.value->>4, j.value->>5, j.value->>6 FROM json_each(?1) j`;

/** Geocodes each permit against the active address version (?3) while inserting it. */
const PERMIT_SQL = `INSERT INTO od_permits (version, permit_no, type, type_descr, category, building_type, issued, structure,
    fee, floors, units, area, contractor, address, occupancy_start, occupancy_end, ex_ville, x, y)
  SELECT ?2, j.value->>0, j.value->>1, j.value->>2, j.value->>3, j.value->>4, j.value->>5, j.value->>6,
    j.value->>7, j.value->>8, j.value->>9, j.value->>10, j.value->>11, j.value->>12, j.value->>13, j.value->>14, j.value->>15, a.x, a.y
  FROM json_each(?1) j
  LEFT JOIN od_addresses a ON a.rowid = (
    SELECT b.rowid FROM od_addresses b
    WHERE b.version = ?3 AND b.street_key = j.value->>16 AND b.civic = j.value->>17
      AND CASE WHEN COALESCE(j.value->>15, '') <> '' THEN b.ex_ville = j.value->>15
        ELSE (SELECT COUNT(DISTINCT c.ex_ville) FROM od_addresses c
              WHERE c.version = ?3 AND c.street_key = j.value->>16 AND c.civic = j.value->>17) = 1 END
    ORDER BY (b.letter = j.value->>18) DESC LIMIT 1)`;

const ROADWORK_SQL = `INSERT INTO od_roadwork (version, type, status, starts, ends, remark, nature, alert511, circulation, public,
    obstruction, responsible, location, minx, miny, maxx, maxy, wkt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

interface LoadCtx {
  od: OdStore;
  version: number;
  now: Date;
}
interface LoadResult {
  rows: number;
  skipped: number;
  extra?: Partial<DatasetState>;
}

/** Fails the load when most geometries are outside Laval in MTM 8 (e.g. the file switched to degrees). */
function coordCheck(bad: number, total: number) {
  if (total >= 10 && bad > total / 2) throw new CoordinateSystemError("coordinates are not MTM zone 8");
}

async function loadRecords(ds: DatasetId, ctx: LoadCtx, records: AsyncIterable<Record<string, string>>, addressVersion: number | null): Promise<LoadResult> {
  const db = ctx.od.d1;
  const w = new BatchWriter(db);
  let rows = 0;
  let skipped = 0;
  let bad = 0;
  let first = true;
  const header = (rec: Record<string, string>) => {
    if (first) {
      checkColumns(ds, rec);
      first = false;
    }
  };

  if (ds === "addresses") {
    const jw = new JsonRowWriter(w, db, ADDRESS_SQL, [ctx.version]);
    for await (const rec of records) {
      header(rec);
      const a = addressFromRecord(rec);
      if (!a) {
        skipped++;
        continue;
      }
      if (!inLavalMtm8([a.x, a.y])) bad++;
      await jw.add([a.civic, a.letter, a.street, a.street_key, a.ex_ville, a.x, a.y]);
      rows++;
    }
    coordCheck(bad, rows);
    await jw.flush();
    const exVilles = await ctx.od.buildStreets(ctx.version);
    return { rows, skipped, extra: { ex_villes: exVilles } };
  }

  if (ds === "permits") {
    const jw = new JsonRowWriter(w, db, PERMIT_SQL, [ctx.version, addressVersion ?? -1]);
    for await (const rec of records) {
      header(rec);
      const p = permitFromRecord(rec, OPENDATA.permitsSince);
      if (!p) {
        skipped++;
        continue;
      }
      await jw.add(p);
      rows++;
    }
    await jw.flush();
    const g = await db.prepare("SELECT COUNT(*) AS n FROM od_permits WHERE version = ?1 AND x IS NOT NULL").bind(ctx.version).first<{ n: number }>();
    return { rows, skipped, extra: { geocoded: g?.n ?? 0 } };
  }

  if (ds === "roadwork") {
    const cutoff = new Date(ctx.now.getTime() - OPENDATA.roadworkKeepDays * 86_400_000).toISOString().slice(0, 10);
    for await (const rec of records) {
      header(rec);
      const r = roadworkFromRecord(rec, cutoff);
      if (!r) {
        skipped++;
        continue;
      }
      if (!bboxInLaval(r.bbox)) bad++;
      const b = r.bbox;
      const stmt = db
        .prepare(ROADWORK_SQL)
        .bind(ctx.version, r.type, r.status, r.starts, r.ends, r.remark, r.nature, r.alert511, r.circulation, r.public, r.obstruction, r.responsible, r.location, b.minx, b.miny, b.maxx, b.maxy, r.wkt);
      await w.add(stmt, r.wkt.length + 500);
      rows++;
    }
    coordCheck(bad, rows);
    await w.flush();
    return { rows, skipped };
  }

  const layer = LAYER_OF[ds]!;
  for await (const rec of records) {
    header(rec);
    const p = polygonFromRecord(layer, rec);
    let s: ReturnType<OdStore["polygonStmt"]> = null;
    try {
      s = p ? ctx.od.polygonStmt(layer, ctx.version, p.id, p.attrs, p.wkt) : null;
    } catch {
      s = null; // geometry doesn't parse
    }
    if (!s) {
      skipped++;
      continue;
    }
    if (!bboxInLaval(s.bbox)) bad++;
    await w.add(s.stmt, s.bytes);
    rows++;
  }
  coordCheck(bad, rows);
  await w.flush();
  return { rows, skipped };
}

// ---------- run ----------

export interface OpenDataOptions {
  fetch: OdFetch;
  /** Only these datasets (default: all, addresses first). */
  datasets?: DatasetId[];
  /** Reload even when the source is unchanged. */
  force?: boolean;
  now?: Date;
  timeLimitMs?: number;
}

export interface OpenDataReport {
  started_at: string;
  finished_at?: string;
  skipped?: string;
  datasets: Partial<Record<DatasetId, DatasetStatus>>;
}

export async function runOpenData(env: Env, opts: OpenDataOptions): Promise<OpenDataReport> {
  const od = new OdStore(env.DB);
  const now = opts.now ?? new Date();
  const started = Date.now();
  const report: OpenDataReport = { started_at: now.toISOString(), datasets: {} };
  if (!(await od.meta.acquireLock("opendata", OPENDATA.lockMs))) {
    report.skipped = "another open-data import is running";
    return report;
  }
  const ua = userAgent(env.PROJECT_URL);
  const wanted = new Set(opts.datasets?.length ? opts.datasets : DATASET_IDS);
  try {
    for (const ds of DATASET_IDS) {
      if (!wanted.has(ds)) continue;
      if (Date.now() - started > (opts.timeLimitMs ?? OPENDATA.runTimeMs)) {
        report.datasets[ds] = { at: new Date().toISOString(), ok: false, skipped: "time limit: next run" };
        continue;
      }
      let status: DatasetStatus;
      try {
        status = await importDataset(od, ds, { fetcher: opts.fetch, ua, now, force: !!opts.force });
      } catch (e) {
        logErrorName(`opendata ${ds}`, e);
        status = { at: new Date().toISOString(), ok: false, error: e instanceof Error ? e.name : typeof e };
      }
      report.datasets[ds] = status;
      try {
        await od.setStatus(ds, status);
      } catch (e) {
        logErrorName(`opendata ${ds} status`, e);
      }
    }
  } finally {
    report.finished_at = new Date().toISOString();
    try {
      await od.meta.setJson("od_last_run", report);
    } catch (e) {
      logErrorName("opendata last_run", e);
    }
    try {
      await od.meta.releaseLock("opendata");
    } catch (e) {
      logErrorName("opendata unlock", e);
    }
  }
  return report;
}

async function importDataset(od: OdStore, ds: DatasetId, c: { fetcher: OdFetch; ua: string; now: Date; force: boolean }): Promise<DatasetStatus> {
  const pkg = await packageShow(c.fetcher, DATASETS[ds].pkg, c.ua);
  const res = pickCsvResource(pkg);
  const addrState = ds === "permits" ? await od.state("addresses") : null;
  // Permits are geocoded against the addresses, so a new address version reloads them.
  const sourceKey = ds === "permits" ? `${res.modified}|addresses:${addrState?.version ?? "none"}` : res.modified;
  const cur = await od.state(ds);
  if (!c.force && cur?.source_key === sourceKey) {
    return { at: new Date().toISOString(), ok: true, skipped: "unchanged", rows: cur.rows, version: cur.version };
  }
  // Leftovers of an interrupted load (any version but the active one).
  await od.deleteRows(ds, { except: cur?.version ?? null });
  const version = Math.max(Date.now(), (cur?.version ?? 0) + 1);
  try {
    const dl = await safeFetch(c.fetcher, res.url, { timeoutMs: OPENDATA.downloadTimeoutMs, accept: "text/csv,*/*", userAgent: c.ua });
    if (dl.status !== 200 || !dl.body) {
      await dl.body?.cancel().catch(() => {});
      throw new HttpStatusError(dl.status);
    }
    const r = await loadRecords(ds, { od, version, now: c.now }, csvRecords(dl.body, OPENDATA.maxBytes), addrState?.version ?? null);
    if (!r.rows) throw new EmptyDatasetError("no rows");
    const state: DatasetState = {
      version,
      source_key: sourceKey,
      title: pkg.title ?? DATASETS[ds].pkg,
      data_date: res.modified.slice(0, 10),
      rows: r.rows,
      loaded_at: new Date().toISOString(),
      ...r.extra,
    };
    await od.setState(ds, state); // the switch: queries now read `version`
  } catch (e) {
    await od.deleteRows(ds, { version }).catch((err) => logErrorName(`opendata ${ds} cleanup`, err));
    throw e;
  }
  // Old rows go after the switch; if this fails, the next run removes them.
  await od.deleteRows(ds, { except: version }).catch((e) => logErrorName(`opendata ${ds} old rows`, e));
  return { at: new Date().toISOString(), ok: true, rows: (await od.state(ds))?.rows, version };
}
