// D1 access for the open-data tables (migrations/0002_opendata.sql).

import { DEFAULTS, OPENDATA, type DatasetId } from "./config";
import { bboxOf, distanceToGeometry, parseWkt, pointInGeometry, type Bbox, type Pt } from "./geo";
import { Store } from "./store";

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** The active, fully loaded version of a dataset (meta `od:<dataset>`; flipped in one write). */
export interface DatasetState {
  version: number;
  /** What the source was when loaded (resource last_modified, plus the address version for permits). */
  source_key: string;
  /** Dataset title on Données Québec. */
  title: string;
  /** Date of the data (resource last_modified), YYYY-MM-DD. */
  data_date: string | null;
  rows: number;
  loaded_at: string;
  /** addresses only: the ex-ville names present. */
  ex_villes?: string[];
  /** permits and sites: how many got coordinates. */
  geocoded?: number;
  /** sites only: how each site was placed on the map. */
  placement?: SitePlacement;
}

/** How the leisure sites were placed at import (sites-de-loisirs has no coordinates). */
export interface SitePlacement {
  /** Civic number and street found in the address list. */
  exact: number;
  /** Street found, number not: the nearest number on the street was used. */
  nearest_civic: number;
  /** No address, street not in the list, or several ex-villes and no way to choose. */
  not_placed: number;
}

/** Outcome of the last attempt for a dataset (meta `od_status:<dataset>`). */
export interface DatasetStatus {
  at: string;
  ok: boolean;
  skipped?: string;
  /** Error name only: messages can echo data. */
  error?: string;
  rows?: number;
  version?: number;
  /** sites only: how the sites were placed. */
  placement?: SitePlacement;
}

export interface AddressRow {
  civic: number;
  letter: string;
  street: string;
  street_key: string;
  ex_ville: string;
  x: number;
  y: number;
}
export interface StreetRow {
  street_key: string;
  street: string;
  ex_ville: string;
  civic_min: number;
  civic_max: number;
  n: number;
}
export interface PolygonHit {
  id: string;
  attrs: Record<string, string>;
}
export interface RoadworkRow {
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
  distance_m: number;
}
export interface PermitRow {
  permit_no: string | null;
  type: string | null;
  type_descr: string | null;
  category: string | null;
  building_type: string | null;
  issued: string | null;
  structure: string | null;
  fee: number | null;
  floors: number | null;
  units: number | null;
  area: number | null;
  contractor: string | null;
  address: string | null;
  ex_ville: string | null;
  occupancy_start: string | null;
  occupancy_end: string | null;
  distance_m: number;
}

export type Layer = "district" | "zoning" | "sector";
export const LAYER_OF: Partial<Record<DatasetId, Layer>> = { districts: "district", zoning: "zoning", sectors: "sector" };

/** Tables a dataset writes to (polygon layers share one table). */
export const TABLE_OF: Record<DatasetId, string> = {
  addresses: "od_addresses",
  districts: "od_polygons",
  zoning: "od_polygons",
  sectors: "od_polygons",
  roadwork: "od_roadwork",
  sites: "od_sites",
  bike_paths: "od_bike_paths",
  permits: "od_permits",
};

/** One facility (plateau) of a leisure site. */
export interface SiteFacility {
  name: string | null;
  type: string | null;
  capacity: number | null;
  /** ind_sans_reserv: true "O" (usable without booking), false "N", null when not given. */
  no_booking: boolean | null;
}

export interface SiteRow {
  code: string;
  name: string;
  site_type: string | null;
  sector_no: string | null;
  sector_name: string | null;
  phone: string | null;
  civic: number | null;
  street: string | null;
  postal_code: string | null;
  facilities: SiteFacility[];
  x: number | null;
  y: number | null;
  ex_ville: string | null;
  geo_street: string | null;
  geo_civic: number | null;
  match: "exact" | "nearest_civic" | null;
}

export interface BikePathRow {
  equipment: string | null;
  route_verte: string | null;
  route_cmm: string | null;
  velo_express: string | null;
  wkt: string;
}

/** An address that may place a leisure site: `code` is the site, `target` the civic number looked for. */
export type SiteCandidate = AddressRow & { code: string; target: number };

/** Most rows a radius query reads before computing exact distances. */
const NEAR_CAP = 5000;

/**
 * Collects statements and runs them in D1 batches of bounded size: one batch is one
 * query for D1's per-invocation limit, and keeping each under maxJsonParamBytes avoids
 * the "D1 DB is overloaded" failures seen on 2026-11-15.
 */
export class BatchWriter {
  private stmts: D1PreparedStatement[] = [];
  private bytes = 0;
  batches = 0;
  constructor(private db: D1Database, private maxBytes = DEFAULTS.maxJsonParamBytes, private maxStmts = OPENDATA.maxStmtsPerBatch) {}
  async add(stmt: D1PreparedStatement, bytes: number) {
    if (this.stmts.length && (this.bytes + bytes > this.maxBytes || this.stmts.length >= this.maxStmts)) await this.flush();
    this.stmts.push(stmt);
    this.bytes += bytes;
  }
  async flush() {
    if (!this.stmts.length) return;
    const s = this.stmts;
    this.stmts = [];
    this.bytes = 0;
    await this.db.batch(s);
    this.batches++;
  }
}

/**
 * Rows as compact JSON arrays, one `INSERT … SELECT … FROM json_each(?1)` per ~200 KB.
 * Only for rows with small fields: big text (WKT) goes in plain statements instead, as
 * extracting large JSON fields per row is what overloaded D1 before.
 */
export class JsonRowWriter {
  private rows: string[] = [];
  private bytes = 2;
  rowsWritten = 0;
  constructor(private w: BatchWriter, private db: D1Database, private sql: string, private extra: unknown[], private maxStmtBytes = OPENDATA.maxStmtBytes) {}
  async add(row: unknown[]) {
    const j = JSON.stringify(row);
    const n = byteLength(j) + 1;
    if (this.rows.length && this.bytes + n > this.maxStmtBytes) await this.cut();
    this.rows.push(j);
    this.bytes += n;
  }
  private async cut() {
    if (!this.rows.length) return;
    const json = `[${this.rows.join(",")}]`;
    this.rowsWritten += this.rows.length;
    this.rows = [];
    this.bytes = 2;
    await this.w.add(this.db.prepare(this.sql).bind(json, ...this.extra), json.length);
  }
  async flush() {
    await this.cut();
    await this.w.flush();
  }
}

export class OdStore {
  readonly meta: Store;
  constructor(private db: D1Database) {
    this.meta = new Store(db);
  }

  state(ds: DatasetId) {
    return this.meta.getJson<DatasetState>(`od:${ds}`);
  }
  setState(ds: DatasetId, s: DatasetState) {
    return this.meta.setJson(`od:${ds}`, s);
  }
  status(ds: DatasetId) {
    return this.meta.getJson<DatasetStatus>(`od_status:${ds}`);
  }
  setStatus(ds: DatasetId, s: DatasetStatus) {
    return this.meta.setJson(`od_status:${ds}`, s);
  }

  /**
   * Deletes a dataset's rows: of one version, or of every version except `keep`.
   * In chunks, so no single statement touches 100k+ rows.
   */
  async deleteRows(ds: DatasetId, opts: { version: number } | { except: number | null }): Promise<number> {
    const table = TABLE_OF[ds];
    const layer = LAYER_OF[ds] ?? null;
    const cond =
      "version" in opts
        ? "version = ?1"
        : "(?1 IS NULL OR version <> ?1)";
    const v = "version" in opts ? opts.version : opts.except;
    const layerCond = layer ? " AND layer = ?3" : "";
    let total = 0;
    const tables = ds === "addresses" ? [table, "od_streets"] : [table];
    for (const t of tables) {
      while (true) {
        const sql = `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE ${cond}${t === "od_polygons" ? layerCond : ""} LIMIT ?2)`;
        const stmt = this.db.prepare(sql);
        const r = await (t === "od_polygons" && layer ? stmt.bind(v, OPENDATA.deleteChunk, layer) : stmt.bind(v, OPENDATA.deleteChunk)).run();
        const n = r.meta?.changes ?? 0;
        total += n;
        if (n < OPENDATA.deleteChunk) break;
      }
    }
    return total;
  }

  // ---------- addresses ----------

  /** Builds od_streets for a freshly loaded address version; returns the ex-ville names. */
  async buildStreets(version: number): Promise<string[]> {
    await this.db
      .prepare(
        `INSERT INTO od_streets (version, street_key, street, ex_ville, civic_min, civic_max, n)
         SELECT version, street_key, MIN(street), ex_ville, MIN(civic), MAX(civic), COUNT(*)
         FROM od_addresses WHERE version = ?1 GROUP BY street_key, ex_ville`,
      )
      .bind(version)
      .run();
    const r = await this.db.prepare("SELECT DISTINCT ex_ville FROM od_streets WHERE version = ?1 ORDER BY ex_ville").bind(version).all<{ ex_ville: string }>();
    return r.results.map((x) => x.ex_ville);
  }

  async addressesAt(version: number, keys: string[], civic: number): Promise<AddressRow[]> {
    if (!keys.length) return [];
    const r = await this.db
      .prepare(
        `SELECT civic, letter, street, street_key, ex_ville, x, y FROM od_addresses
         WHERE version = ?1 AND street_key IN (SELECT value FROM json_each(?2)) AND civic = ?3
         ORDER BY ex_ville, letter LIMIT 50`,
      )
      .bind(version, JSON.stringify(keys.slice(0, 20)), civic)
      .all<AddressRow>();
    return r.results;
  }

  async streetsByKey(version: number, key: string): Promise<StreetRow[]> {
    const r = await this.db
      .prepare("SELECT street_key, street, ex_ville, civic_min, civic_max, n FROM od_streets WHERE version = ?1 AND street_key = ?2 ORDER BY n DESC")
      .bind(version, key)
      .all<StreetRow>();
    return r.results;
  }

  /** Streets whose key contains any of the probes (a few thousand rows scanned at most). */
  async streetsLike(version: number, probes: string[]): Promise<StreetRow[]> {
    const ps = probes.slice(0, 3).map((p) => p.replace(/[\\%_]/g, (c) => `\\${c}`));
    if (!ps.length) return [];
    const r = await this.db
      .prepare(
        `SELECT street_key, street, ex_ville, civic_min, civic_max, n FROM od_streets
         WHERE version = ?1 AND EXISTS (SELECT 1 FROM json_each(?2) p WHERE od_streets.street_key LIKE '%' || p.value || '%' ESCAPE '\\')
         LIMIT 300`,
      )
      .bind(version, JSON.stringify(ps))
      .all<StreetRow>();
    return r.results;
  }

  /** The address on a street (and ex-ville) whose number is closest, same side (parity) first. */
  async nearestCivic(version: number, key: string, exVille: string, civic: number): Promise<AddressRow | null> {
    return this.db
      .prepare(
        `SELECT civic, letter, street, street_key, ex_ville, x, y FROM od_addresses
         WHERE version = ?1 AND street_key = ?2 AND ex_ville = ?3
         ORDER BY ABS(civic - ?4) + (CASE WHEN (civic % 2) = (?4 % 2) THEN 0 ELSE 0.5 END), letter LIMIT 1`,
      )
      .bind(version, key, exVille, civic)
      .first<AddressRow>();
  }

  /**
   * Addresses for many (site, street key, civic) triples in one query. CROSS JOIN keeps json_each
   * as the outer loop so the (version, street_key, civic) index is used: with a plain JOIN the
   * planner scanned the whole table (28 M rows read on D1, 2026-11-15).
   */
  async addressesForSites(version: number, pairs: [string, string, number][]): Promise<SiteCandidate[]> {
    if (!pairs.length) return [];
    const r = await this.db
      .prepare(
        `SELECT j.value->>0 AS code, j.value->>2 AS target, a.civic, a.letter, a.street, a.street_key, a.ex_ville, a.x, a.y
         FROM json_each(?2) j CROSS JOIN od_addresses a
         ON a.version = ?1 AND a.street_key = j.value->>1 AND a.civic = j.value->>2`,
      )
      .bind(version, JSON.stringify(pairs))
      .all<SiteCandidate>();
    return r.results;
  }

  /** For each (site, street key, civic): the address with the nearest number on that street, one per ex-ville. */
  async nearestForSites(version: number, pairs: [string, string, number][]): Promise<SiteCandidate[]> {
    if (!pairs.length) return [];
    const r = await this.db
      .prepare(
        `SELECT code, target, civic, letter, street, street_key, ex_ville, x, y FROM (
           SELECT j.value->>0 AS code, j.value->>2 AS target, a.civic, a.letter, a.street, a.street_key, a.ex_ville, a.x, a.y,
             ROW_NUMBER() OVER (PARTITION BY j.value->>0, a.ex_ville ORDER BY ABS(a.civic - (j.value->>2)), a.letter) AS rn
           FROM json_each(?2) j CROSS JOIN od_addresses a ON a.version = ?1 AND a.street_key = j.value->>1)
         WHERE rn = 1`,
      )
      .bind(version, JSON.stringify(pairs))
      .all<SiteCandidate>();
    return r.results;
  }

  // ---------- polygons ----------

  async polygonsAt(layer: Layer, version: number, p: Pt): Promise<PolygonHit[]> {
    const r = await this.db
      .prepare(
        `SELECT id, attrs, wkt FROM od_polygons
         WHERE layer = ?1 AND version = ?2 AND minx <= ?3 AND maxx >= ?3 AND miny <= ?4 AND maxy >= ?4 LIMIT 200`,
      )
      .bind(layer, version, p[0], p[1])
      .all<{ id: string; attrs: string; wkt: string }>();
    const out: PolygonHit[] = [];
    for (const row of r.results) {
      try {
        if (pointInGeometry(p, parseWkt(row.wkt))) out.push({ id: row.id, attrs: JSON.parse(row.attrs) });
      } catch {
        // A geometry that doesn't parse can't contain the point; it was checked at import.
      }
    }
    return out;
  }

  async polygonList(layer: Layer, version: number): Promise<PolygonHit[]> {
    const r = await this.db
      .prepare("SELECT id, attrs FROM od_polygons WHERE layer = ?1 AND version = ?2 ORDER BY CAST(id AS INTEGER), id LIMIT 500")
      .bind(layer, version)
      .all<{ id: string; attrs: string }>();
    return r.results.map((x) => ({ id: x.id, attrs: JSON.parse(x.attrs) }));
  }

  /** Every polygon of a layer with its geometry text (sectors: 6 rows; districts: 22). */
  async polygonGeometries(layer: Layer, version: number): Promise<(PolygonHit & { wkt: string })[]> {
    const r = await this.db
      .prepare("SELECT id, attrs, wkt FROM od_polygons WHERE layer = ?1 AND version = ?2 ORDER BY CAST(id AS INTEGER), id LIMIT 500")
      .bind(layer, version)
      .all<{ id: string; attrs: string; wkt: string }>();
    return r.results.map((x) => ({ id: x.id, attrs: JSON.parse(x.attrs), wkt: x.wkt }));
  }

  async polygonById(layer: Layer, version: number, id: string): Promise<(PolygonHit & { wkt: string }) | null> {
    const row = await this.db
      .prepare("SELECT id, attrs, wkt FROM od_polygons WHERE layer = ?1 AND version = ?2 AND id = ?3 LIMIT 1")
      .bind(layer, version, id)
      .first<{ id: string; attrs: string; wkt: string }>();
    return row ? { id: row.id, attrs: JSON.parse(row.attrs), wkt: row.wkt } : null;
  }

  // ---------- leisure sites and bike paths ----------

  /** Every leisure site of a version (252 in the 2021 file): the guide filters them in the Worker. */
  async sitesAll(version: number): Promise<SiteRow[]> {
    const r = await this.db
      .prepare(
        `SELECT code, name, site_type, sector_no, sector_name, phone, civic, street, postal_code, facilities, x, y, ex_ville, geo_street, geo_civic, match
         FROM od_sites WHERE version = ?1 LIMIT 5000`,
      )
      .bind(version)
      .all<Omit<SiteRow, "facilities"> & { facilities: string }>();
    return r.results.map((row) => {
      let facilities: SiteFacility[] = [];
      try {
        const f = JSON.parse(row.facilities);
        if (Array.isArray(f)) facilities = f;
      } catch {
        // Written by the importer as JSON; an unreadable value just lists no facility.
      }
      return { ...row, facilities };
    });
  }

  /** Paths whose bounding box comes within `window` metres of p (exact distances are computed by the caller). */
  async bikePathsNear(version: number, p: Pt, window: number): Promise<{ rows: BikePathRow[]; capped: boolean }> {
    const r = await this.db
      .prepare(
        `SELECT equipment, route_verte, route_cmm, velo_express, wkt FROM od_bike_paths
         WHERE version = ?1 AND minx <= ?2 + ?4 AND maxx >= ?2 - ?4 AND miny <= ?3 + ?4 AND maxy >= ?3 - ?4
         LIMIT ?5`,
      )
      .bind(version, p[0], p[1], window, NEAR_CAP)
      .all<BikePathRow>();
    return { rows: r.results, capped: r.results.length >= NEAR_CAP };
  }

  // ---------- roadwork ----------

  /**
   * Obstructions within `radius` metres that haven't ended before `today` (YYYY-MM-DD);
   * without planned ones, only those already started by `now` (YYYY-MM-DDTHH:MM:SS).
   */
  async roadworkNear(version: number, p: Pt, radius: number, opts: { today: string; now: string; includePlanned: boolean }): Promise<{ rows: RoadworkRow[]; capped: boolean }> {
    const r = await this.db
      .prepare(
        `SELECT type, status, starts, ends, remark, nature, alert511, circulation, public, obstruction, responsible, location, wkt
         FROM od_roadwork
         WHERE version = ?1 AND minx <= ?2 + ?4 AND maxx >= ?2 - ?4 AND miny <= ?3 + ?4 AND maxy >= ?3 - ?4
           AND (ends IS NULL OR substr(ends, 1, 10) >= ?5)
           AND (?7 = 1 OR starts IS NULL OR starts <= ?6)
         LIMIT ?8`,
      )
      .bind(version, p[0], p[1], radius, opts.today, opts.now, opts.includePlanned ? 1 : 0, NEAR_CAP)
      .all<Omit<RoadworkRow, "distance_m"> & { wkt: string }>();
    const rows: RoadworkRow[] = [];
    for (const { wkt, ...row } of r.results) {
      let d: number;
      try {
        d = distanceToGeometry(p, parseWkt(wkt));
      } catch {
        continue;
      }
      if (d <= radius) rows.push({ ...row, distance_m: Math.round(d) });
    }
    rows.sort((a, b) => a.distance_m - b.distance_m || (a.starts ?? "").localeCompare(b.starts ?? ""));
    return { rows, capped: r.results.length >= NEAR_CAP };
  }

  // ---------- permits ----------

  async permitsNear(version: number, p: Pt, radius: number, since: string): Promise<{ rows: PermitRow[]; capped: boolean }> {
    const r = await this.db
      .prepare(
        `SELECT permit_no, type, type_descr, category, building_type, issued, structure, fee, floors, units, area,
           contractor, address, ex_ville, occupancy_start, occupancy_end, x, y
         FROM od_permits
         WHERE version = ?1 AND x BETWEEN ?2 - ?4 AND ?2 + ?4 AND y BETWEEN ?3 - ?4 AND ?3 + ?4 AND issued >= ?5
         LIMIT ?6`,
      )
      .bind(version, p[0], p[1], radius, since, NEAR_CAP)
      .all<Omit<PermitRow, "distance_m"> & { x: number; y: number }>();
    const rows: PermitRow[] = [];
    for (const { x, y, ...row } of r.results) {
      const d = Math.hypot(x - p[0], y - p[1]);
      if (d <= radius) rows.push({ ...row, distance_m: Math.round(d) });
    }
    rows.sort((a, b) => a.distance_m - b.distance_m || (b.issued ?? "").localeCompare(a.issued ?? ""));
    return { rows, capped: r.results.length >= NEAR_CAP };
  }

  // ---------- writes used by the importer ----------

  /** Insert for one polygon row, or null when the geometry has no polygon. Throws WktError on bad WKT. */
  polygonStmt(layer: Layer, version: number, id: string, attrs: Record<string, string>, wkt: string): { stmt: D1PreparedStatement; bytes: number; bbox: Bbox } | null {
    const g = parseWkt(wkt);
    const b = g.polygons.length ? bboxOf(g) : null;
    if (!b) return null;
    const a = JSON.stringify(attrs);
    return {
      bbox: b,
      stmt: this.db
        .prepare("INSERT INTO od_polygons (layer, version, id, attrs, minx, miny, maxx, maxy, wkt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(layer, version, id, a, b.minx, b.miny, b.maxx, b.maxy, wkt),
      bytes: byteLength(wkt) + byteLength(a),
    };
  }

  prepare(sql: string) {
    return this.db.prepare(sql);
  }
  get d1() {
    return this.db;
  }
}
