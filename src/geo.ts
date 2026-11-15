// Planar geometry on Laval's open data. Every file we import uses NAD83 / MTM zone 8
// (EPSG:32188), in metres, so distances are plain Euclidean metres: no reprojection.

export type Pt = [number, number];

/** Everything a WKT string holds, flattened: collections simply add to each list. */
export interface Geometry {
  points: Pt[];
  lines: Pt[][];
  /** Each polygon is a list of rings: the outer ring first, then holes. */
  polygons: Pt[][][];
}

export interface Bbox {
  minx: number;
  miny: number;
  maxx: number;
  maxy: number;
}

export class WktError extends Error {
  override name = "WktError";
}

const NUM = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
const WORD = /[A-Za-z]+/y;

/**
 * Parses POINT, MULTIPOINT, LINESTRING, MULTILINESTRING, POLYGON, MULTIPOLYGON and
 * GEOMETRYCOLLECTION, with optional Z/M/ZM (extra ordinates are ignored) and EMPTY.
 * Tolerates the City's spacing ("POLYGON  (( 290099.79 5060909.00, …))").
 */
export function parseWkt(wkt: string): Geometry {
  const g: Geometry = { points: [], lines: [], polygons: [] };
  let i = 0;
  const s = wkt;
  const ws = () => {
    while (i < s.length && (s.charCodeAt(i) <= 32)) i++;
  };
  const expect = (c: string) => {
    ws();
    if (s[i] !== c) throw new WktError(`expected "${c}" at ${i}`);
    i++;
  };
  const peek = () => {
    ws();
    return s[i];
  };
  const word = (): string => {
    ws();
    WORD.lastIndex = i;
    const m = WORD.exec(s);
    if (!m) throw new WktError(`expected a word at ${i}`);
    i += m[0].length;
    return m[0].toUpperCase();
  };
  const num = (): number => {
    ws();
    NUM.lastIndex = i;
    const m = NUM.exec(s);
    if (!m) throw new WktError(`expected a number at ${i}`);
    i += m[0].length;
    return Number(m[0]);
  };
  const coord = (): Pt => {
    const x = num();
    const y = num();
    // Skip Z / M ordinates.
    while (true) {
      const c = peek();
      if (c === "," || c === ")" || c === undefined) break;
      num();
    }
    return [x, y];
  };
  const coordList = (): Pt[] => {
    expect("(");
    const out: Pt[] = [coord()];
    while (peek() === ",") {
      i++;
      out.push(coord());
    }
    expect(")");
    return out;
  };
  const listOf = <T>(item: () => T): T[] => {
    expect("(");
    const out: T[] = [item()];
    while (peek() === ",") {
      i++;
      out.push(item());
    }
    expect(")");
    return out;
  };
  /** Returns true when the geometry is EMPTY. */
  const header = (): boolean => {
    ws();
    const save = i;
    WORD.lastIndex = i;
    const m = WORD.exec(s);
    if (m) {
      const w = m[0].toUpperCase();
      if (w === "Z" || w === "M" || w === "ZM") {
        i += m[0].length;
        return header();
      }
      if (w === "EMPTY") {
        i += m[0].length;
        return true;
      }
    }
    i = save;
    return false;
  };
  const geometry = () => {
    const type = word();
    if (header()) return;
    switch (type) {
      case "POINT":
        expect("(");
        g.points.push(coord());
        expect(")");
        return;
      case "MULTIPOINT":
        // Both "MULTIPOINT ((1 2), (3 4))" and "MULTIPOINT (1 2, 3 4)".
        g.points.push(
          ...listOf(() => {
            if (peek() === "(") {
              i++;
              const p = coord();
              expect(")");
              return p;
            }
            return coord();
          }),
        );
        return;
      case "LINESTRING":
        g.lines.push(coordList());
        return;
      case "MULTILINESTRING":
        g.lines.push(...listOf(coordList));
        return;
      case "POLYGON":
        g.polygons.push(listOf(coordList));
        return;
      case "MULTIPOLYGON":
        g.polygons.push(...listOf(() => listOf(coordList)));
        return;
      case "GEOMETRYCOLLECTION":
        listOf(() => {
          geometry();
          return 0;
        });
        return;
      default:
        throw new WktError(`unsupported geometry type ${type}`);
    }
  };
  geometry();
  ws();
  if (i < s.length) throw new WktError(`trailing text at ${i}`);
  return g;
}

export function isEmpty(g: Geometry): boolean {
  return !g.points.length && !g.lines.length && !g.polygons.length;
}

export function bboxOf(g: Geometry): Bbox | null {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  const add = (p: Pt) => {
    if (p[0] < minx) minx = p[0];
    if (p[0] > maxx) maxx = p[0];
    if (p[1] < miny) miny = p[1];
    if (p[1] > maxy) maxy = p[1];
  };
  g.points.forEach(add);
  for (const l of g.lines) l.forEach(add);
  // The outer ring bounds the polygon.
  for (const poly of g.polygons) poly[0]?.forEach(add);
  return Number.isFinite(minx) ? { minx, miny, maxx, maxy } : null;
}

export const distance = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Distance from p to the segment ab. */
export function pointSegmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return distance(p, a);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

export function pointLineDistance(p: Pt, line: Pt[]): number {
  if (line.length === 1) return distance(p, line[0]);
  let best = Infinity;
  for (let k = 1; k < line.length; k++) best = Math.min(best, pointSegmentDistance(p, line[k - 1], line[k]));
  return best;
}

/** Even-odd ray casting. Points exactly on the boundary may fall either way. */
export function pointInRing(p: Pt, ring: Pt[]): boolean {
  const [x, y] = p;
  let inside = false;
  for (let k = 0, j = ring.length - 1; k < ring.length; j = k++) {
    const [xi, yi] = ring[k];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Inside the outer ring and in none of the holes. */
export function pointInPolygon(p: Pt, rings: Pt[][]): boolean {
  if (!rings.length || !pointInRing(p, rings[0])) return false;
  for (let k = 1; k < rings.length; k++) if (pointInRing(p, rings[k])) return false;
  return true;
}

/** True when p is inside any polygon of the geometry (multipolygons and holes included). */
export function pointInGeometry(p: Pt, g: Geometry): boolean {
  return g.polygons.some((poly) => pointInPolygon(p, poly));
}

/** Shortest distance in metres from p to the geometry; 0 inside a polygon. */
export function distanceToGeometry(p: Pt, g: Geometry): number {
  let best = Infinity;
  for (const q of g.points) best = Math.min(best, distance(p, q));
  for (const l of g.lines) best = Math.min(best, pointLineDistance(p, l));
  for (const poly of g.polygons) {
    if (pointInPolygon(p, poly)) return 0;
    for (const ring of poly) best = Math.min(best, pointLineDistance(p, ring));
  }
  return best;
}

export const bboxContains = (b: Bbox, p: Pt) => p[0] >= b.minx && p[0] <= b.maxx && p[1] >= b.miny && p[1] <= b.maxy;

/** Length of a line in metres. */
export function lineLength(line: Pt[]): number {
  let total = 0;
  for (let k = 1; k < line.length; k++) total += distance(line[k - 1], line[k]);
  return total;
}

/** Length of the segment ab that lies within `r` metres of p (the part of ab inside the circle). */
export function segmentLengthWithin(a: Pt, b: Pt, p: Pt, r: number): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return 0;
  // |a + t(b - a) - p|^2 = r^2, solved for t.
  const fx = a[0] - p[0];
  const fy = a[1] - p[1];
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * len2 * C;
  if (disc <= 0) return 0;
  const s = Math.sqrt(disc);
  const t0 = Math.max(0, (-B - s) / (2 * len2));
  const t1 = Math.min(1, (-B + s) / (2 * len2));
  return t1 > t0 ? (t1 - t0) * Math.sqrt(len2) : 0;
}

/** Total length of the geometry's lines that lies within `r` metres of p. */
export function lengthWithinRadius(g: Geometry, p: Pt, r: number): number {
  let total = 0;
  for (const l of g.lines) for (let k = 1; k < l.length; k++) total += segmentLengthWithin(l[k - 1], l[k], p, r);
  return total;
}
