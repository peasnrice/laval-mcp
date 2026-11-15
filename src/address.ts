// Address normalisation and parsing (pure), and resolution against the imported address table.

import type { AddressRow, OdStore, StreetRow } from "./odstore";

export const stripAccents = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "");

/** Lower case, no accents, punctuation / hyphens / apostrophes → spaces, single spaces. */
export function normaliseText(s: string): string {
  return stripAccents(s.toLowerCase())
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export const ABBREVIATIONS: Record<string, string> = {
  boul: "boulevard",
  bd: "boulevard",
  blvd: "boulevard",
  av: "avenue",
  ave: "avenue",
  ch: "chemin",
  mtee: "montee",
  pl: "place",
  terr: "terrasse",
  rte: "route",
  st: "saint",
  ste: "sainte",
  e: "est",
  o: "ouest",
  n: "nord",
  s: "sud",
};

/** Articles left out of street keys: people write "boul Curé-Labelle" for "Boulevard du Curé-Labelle". */
const LINK_WORDS = new Set(["de", "du", "des", "la", "le", "les", "l", "d", "au", "aux"]);

/** Street-type words: they count less when matching streets loosely. */
export const GENERIC_WORDS = new Set([
  "rue", "avenue", "boulevard", "chemin", "montee", "place", "terrasse", "route", "croissant", "cote", "impasse",
  "allee", "promenade", "rang", "carre", "cours", "autoroute", "voie", "square", "passage", "rond", "point", "sentier",
  "est", "ouest", "nord", "sud",
]);

export const expandTokens = (tokens: string[]) => tokens.map((t) => ABBREVIATIONS[t] ?? t);

/** Normalised key of a street name, the same for the published name and for user input. */
export function streetKey(street: string): string {
  return expandTokens(normaliseText(street).split(" ").filter(Boolean))
    .filter((t) => !LINK_WORDS.has(t))
    .join(" ");
}

/** Key of an ex-ville or neighbourhood name ("Ste-Rose" and "Sainte-Rose" agree). */
export const placeKey = streetKey;

const NOISE = new Set(["laval", "qc", "quebec", "canada", "ville"]);
const UNIT_MARKERS = ["app", "apt", "appartement", "unite", "suite", "bureau", "local"];
const POSTAL = /\b[a-z]\d[a-z]\s*\d[a-z]\d\b/gi;

export interface StreetOption {
  /** Street key to try. */
  key: string;
  /** Ex-ville (key) given in the input, if any. */
  hint: string | null;
}

export interface ParsedAddress {
  civic: number | null;
  /** Upper-case letter suffix (209A → "A"), or "". */
  letter: string;
  /** Street keys to try, most literal first. */
  options: StreetOption[];
  /** Notes about how the input was read (e.g. a unit number was ignored). */
  notes: string[];
}

/**
 * Reads "209A boul. Curé-Labelle, Sainte-Rose, Laval QC H7L 2Z9" as civic 209, letter A,
 * street "boulevard cure labelle", ex-ville hint "sainte rose". `places` are the known
 * ex-ville names (from the address table), used to spot a hint in the input.
 */
export function parseAddress(input: string, places: string[] = []): ParsedAddress {
  const notes: string[] = [];
  let s = input.replace(POSTAL, " ");
  // "#4", "# 4"
  s = s.replace(/#\s*[\p{L}\p{N}-]+/gu, () => {
    notes.push("unit number ignored");
    return " ";
  });
  // Canada Post "unit-civic": "4-209 rue X" → civic 209.
  s = s.replace(/^\s*(\d+[a-z]?)\s*-\s*(\d+[a-z]?)\b/i, (_m, _unit, civic) => {
    notes.push("read as unit-civic (unit ignored)");
    return civic;
  });
  const placeKeys = [...new Set(places.map(placeKey))].filter(Boolean).sort((a, b) => b.length - a.length);
  const parts = s.split(/[,;\n]/).map((p) => tokensOf(p, notes)).filter((t) => t.length);
  // Key of a part that is only an ex-ville / place name or noise ("Chomedey", "Laval QC"), else null.
  // Ex-villes named "Laval-…" ("Laval-des-Rapides", "Îles-Laval") are tried before "laval" is
  // dropped as noise; "Laval" alone stays noise.
  const placeOf = (toks: string[]): string | null => {
    for (const keep of [(t: string) => true, (t: string) => t === "laval" || !NOISE.has(t), (t: string) => !NOISE.has(t)]) {
      const key = placeKey(toks.filter(keep).join(" "));
      if (!key) return key;
      if (placeKeys.includes(key)) return key;
    }
    return null;
  };
  // French (Canada Post) style "1, place du Souvenir": a part that is only a civic number
  // (optionally with a letter) belongs with the street in the next part — unless that part is an
  // ex-ville name ("1, Chomedey" has no street) or only noise.
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].length === 1 && /^\d+[a-z]?$/.test(parts[i][0]) && placeOf(parts[i + 1]) === null) {
      parts.splice(i, 2, [...parts[i], ...parts[i + 1]]);
    }
  }
  let hint: string | null = null;
  let street: string[] = [];
  for (const [n, toks] of parts.entries()) {
    if (n > 0) {
      const key = placeOf(toks);
      if (key === "") continue; // "Laval", "QC"
      if (key !== null) {
        hint ??= key;
        continue;
      }
    }
    if (!street.length) street = toks;
  }
  let civic: number | null = null;
  let letter = "";
  const m = street[0]?.match(/^(\d+)([a-z]?)$/);
  if (m) {
    civic = Number(m[1]);
    letter = m[2].toUpperCase();
    street = street.slice(1);
    // "209 A rue X": a lone letter right after the number (not a direction, which comes last).
    if (!letter && street.length > 2 && /^[a-z]$/.test(street[0]) && !ABBREVIATIONS[street[0]]) {
      letter = street[0].toUpperCase();
      street = street.slice(1);
    }
  }
  // Trailing noise: "… laval qc", "… quebec canada".
  const withNoise = street;
  const keyOf = (toks: string[]) => expandTokens(toks).filter((t) => !LINK_WORDS.has(t)).join(" ");
  // Every stage of the stripping: "… iles laval qc", "… iles laval", "… iles".
  const stages = [keyOf(street)];
  while (street.length > 1 && NOISE.has(street[street.length - 1])) {
    street = street.slice(0, -1);
    stages.push(keyOf(street));
  }
  const full = stages[stages.length - 1];
  const noisy = stages[0];
  const endsInPlace = (k: string) => placeKeys.some((p) => k.endsWith(` ${p}`));
  // "… curé labelle sainte rose": try without a trailing ex-ville name too, at every stage of the
  // noise stripping ("… îles-laval qc" ends in the ex-ville "iles laval" once "qc" is gone).
  const first: StreetOption[] = [];
  const later: StreetOption[] = [];
  if (!hint) {
    for (const k of stages.slice().reverse()) {
      for (const p of placeKeys) {
        const key = k.slice(0, -(p.length + 1));
        if (!k.endsWith(` ${p}`) || !key) continue;
        // The ex-ville ran into the stripped noise ("iles laval" → full "… iles"): `full` ends in
        // half an ex-ville, so the street + ex-ville reading goes first.
        (k !== full && key.length < full.length ? first : later).push({ key, hint: p });
      }
    }
  }
  const candidates: StreetOption[] = [...first, ...(full ? [{ key: full, hint }] : []), ...later];
  // A street really named "… Laval" followed by more noise ("1 boulevard Laval QC"): the stage
  // with just that "laval" kept, unless it is an ex-ville name ("… iles laval") or follows one.
  const withLaval = `${full} laval`;
  if (full && stages.includes(withLaval) && withLaval !== noisy && !endsInPlace(withLaval) && !endsInPlace(full)) {
    candidates.push({ key: withLaval, hint });
  }
  // Last resort: every noise word kept (a street whose name really ends in "Laval").
  if (noisy) candidates.push({ key: noisy, hint });
  const options: StreetOption[] = [];
  for (const o of candidates) if (!options.some((x) => x.key === o.key)) options.push(o);
  return { civic, letter, options, notes: [...new Set(notes)] };
}

function tokensOf(part: string, notes: string[]): string[] {
  const toks = normaliseText(part).split(" ").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (UNIT_MARKERS.includes(toks[i]) && i + 1 < toks.length) {
      notes.push("unit number ignored");
      i++;
      continue;
    }
    out.push(toks[i]);
  }
  return out;
}

/** Edit distance, for small typos in street names. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const tokenMatch = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && levenshtein(a, b) <= (a.length >= 9 ? 2 : 1));

/**
 * 0..1 similarity of two street keys. Distinctive words (not "rue", "boulevard", …)
 * carry the score; matching street types add a little.
 */
export function streetSimilarity(inputKey: string, candidateKey: string): number {
  const score = similarity(inputKey, candidateKey);
  // The City names some service roads after their highway: "Desserte sud Laval Ouest (A-440)".
  // People leave the "(A-440)" out: also score the name without it.
  const bare = candidateKey.replace(ROUTE_SUFFIX, "");
  return bare && bare !== candidateKey ? Math.max(score, similarity(inputKey, bare)) : score;
}

/** A highway or route number ending a street key: "… a 440", "… r 335", "… autoroute 13". */
const ROUTE_SUFFIX = / (?:a|r|autoroute|route) \d+$/;

function similarity(inputKey: string, candidateKey: string): number {
  const a = inputKey.split(" ").filter(Boolean);
  const b = candidateKey.split(" ").filter(Boolean);
  const aw = a.filter((t) => !GENERIC_WORDS.has(t));
  const bw = b.filter((t) => !GENERIC_WORDS.has(t));
  if (!aw.length || !bw.length) return 0;
  const used = new Set<number>();
  let hits = 0;
  for (const t of aw) {
    const k = bw.findIndex((u, idx) => !used.has(idx) && tokenMatch(t, u));
    if (k >= 0) {
      used.add(k);
      hits++;
    }
  }
  const core = hits / Math.max(aw.length, bw.length);
  const ag = a.filter((t) => GENERIC_WORDS.has(t));
  const bg = new Set(b.filter((t) => GENERIC_WORDS.has(t)));
  const generic = ag.length ? ag.filter((t) => bg.has(t)).length / ag.length : 0.5;
  return core * 0.9 + generic * 0.1;
}

/** Words of a key worth searching with (longest first). */
export const probeTokens = (key: string) =>
  key
    .split(" ")
    .filter((t) => t.length >= 3 && !GENERIC_WORDS.has(t))
    .sort((x, y) => y.length - x.length)
    .slice(0, 2);

// ---------- resolution ----------

export type MatchQuality = "exact" | "fuzzy_street" | "nearest_civic";

export interface Resolved {
  status: "found";
  match: AddressRow;
  quality: MatchQuality;
  notes: string[];
  /** Other addresses that also fit (same quality), if any. */
  candidates: AddressRow[];
}
export type Resolution =
  | { status: "not_loaded" }
  | Resolved
  | { status: "ambiguous"; candidates: AddressRow[]; notes: string[] }
  | { status: "not_found"; reason: string; suggestions: string[] };

const MAX_CANDIDATES = 5;
const FUZZY_MIN = 0.6;
const rowId = (r: AddressRow) => `${r.civic}|${r.letter}|${r.street}|${r.ex_ville}`;
const dedupe = (rows: AddressRow[]) => rows.filter((r, i) => rows.findIndex((x) => rowId(x) === rowId(r)) === i);

/** Formats an address row as published: "209A Boulevard Curé-Labelle, Sainte-Rose". */
export const addressLabel = (r: AddressRow) => `${r.civic}${r.letter} ${r.street}, ${r.ex_ville}`;

/**
 * Picks among rows with the right civic number: the ex-ville hint first, then the letter.
 * Several different addresses left → ambiguous; never a silent guess.
 */
export function pickAddress(rows: AddressRow[], letter: string, hint: string | null, quality: MatchQuality, notes: string[]): Resolution {
  let rs = dedupe(rows);
  const n = [...notes];
  if (hint) {
    const inPlace = rs.filter((r) => placeKey(r.ex_ville) === hint);
    if (inPlace.length) rs = inPlace;
    else n.push("the ex-ville given doesn't match this address");
  }
  let q = quality;
  if (letter) {
    const withLetter = rs.filter((r) => r.letter === letter);
    if (withLetter.length) rs = withLetter;
    else {
      n.push(`no ${rs[0]?.civic ?? ""}${letter} in the address list`);
      q = "nearest_civic";
    }
  } else {
    const plain = rs.filter((r) => r.letter === "");
    if (plain.length) rs = plain;
    else if (rs.length === 1) {
      n.push(`no plain ${rs[0].civic} in the address list, only ${rs[0].civic}${rs[0].letter}`);
      q = "nearest_civic";
    }
  }
  if (rs.length === 1) return { status: "found", match: rs[0], quality: q, notes: n, candidates: [] };
  return { status: "ambiguous", candidates: rs.slice(0, MAX_CANDIDATES), notes: n };
}

/** Resolves free text to one address of the open-data address table. */
export async function resolveAddress(od: OdStore, input: string): Promise<Resolution> {
  const state = await od.state("addresses");
  if (!state) return { status: "not_loaded" };
  const v = state.version;
  const p = parseAddress(input, state.ex_villes ?? []);
  if (!p.options.length) return { status: "not_found", reason: "no street name found in the address", suggestions: [] };

  if (p.civic === null) {
    const streets = await fuzzyStreets(od, v, p.options);
    return {
      status: "not_found",
      reason: "no civic number: give a number and a street, e.g. \"1 place du Souvenir\"",
      suggestions: streets.slice(0, MAX_CANDIDATES).map((s) => `${s.street}, ${s.ex_ville} (${s.civic_min}–${s.civic_max})`),
    };
  }
  const civic = p.civic;

  // 1. Exact street key and civic number.
  for (const o of p.options) {
    const rows = await od.addressesAt(v, [o.key], civic);
    if (rows.length) return pickAddress(rows, p.letter, o.hint, "exact", p.notes);
  }
  // 2. Known street, unknown number: nearest number on that street, flagged.
  for (const o of p.options) {
    const streets = await od.streetsByKey(v, o.key);
    if (streets.length) return nearest(od, v, streets, civic, o.hint, p.notes);
  }
  // 3. Loose street match. The ex-ville hint is the one of the reading that matched best: a
  // trailing word read as an ex-ville ("… Laval Ouest") is part of the street when the full
  // name scores better.
  const streets = await fuzzyStreets(od, v, p.options);
  if (!streets.length) return { status: "not_found", reason: "street not found in the City's address list", suggestions: [] };
  const hint = streets[0].hint;
  const best = streets.filter((s) => s.score >= streets[0].score - 0.05);
  const rows = await od.addressesAt(v, [...new Set(best.map((s) => s.street_key))], civic);
  if (rows.length) return pickAddress(rows, p.letter, hint, "fuzzy_street", [...p.notes, "street name matched loosely"]);
  return nearest(od, v, best, civic, hint, [...p.notes, "street name matched loosely"]);
}

async function nearest(od: OdStore, v: number, streets: StreetRow[], civic: number, hint: string | null, notes: string[]): Promise<Resolution> {
  let ss = streets;
  if (hint) {
    const inPlace = ss.filter((s) => placeKey(s.ex_ville) === hint);
    if (inPlace.length) ss = inPlace;
  }
  const byStreet: AddressRow[] = [];
  for (const s of ss.slice(0, MAX_CANDIDATES)) {
    const r = await od.nearestCivic(v, s.street_key, s.ex_ville, civic);
    if (r) byStreet.push(r);
  }
  if (!byStreet.length) return { status: "not_found", reason: "street not found in the City's address list", suggestions: [] };
  const n = [...notes, `no ${civic} on this street in the address list: nearest number used`];
  if (byStreet.length === 1) return { status: "found", match: byStreet[0], quality: "nearest_civic", notes: n, candidates: [] };
  return { status: "ambiguous", candidates: byStreet, notes: n };
}

async function fuzzyStreets(od: OdStore, v: number, options: StreetOption[]): Promise<(StreetRow & { score: number; hint: string | null })[]> {
  const probes = [...new Set(options.flatMap((o) => probeTokens(o.key)).map((t) => t.slice(0, 4)))];
  if (!probes.length) return [];
  const rows = await od.streetsLike(v, probes);
  return rows
    .map((r) => {
      // The best-scoring reading (the first one on a tie) gives the score and the hint.
      let score = -1;
      let hint: string | null = null;
      for (const o of options) {
        const sc = streetSimilarity(o.key, r.street_key);
        if (sc > score) [score, hint] = [sc, o.hint];
      }
      return { ...r, score, hint };
    })
    .filter((r) => r.score >= FUZZY_MIN)
    .sort((a, b) => b.score - a.score || b.n - a.n);
}
