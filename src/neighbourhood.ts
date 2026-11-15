// Pure parts of the neighbourhood guide (laval_neighbourhood_guide): place categories for the
// leisure sites, and reading an area name (ex-ville, district or planning sector).

import { levenshtein, normaliseText, placeKey, stripAccents } from "./address";
import type { SiteFacility, SiteRow } from "./odstore";

// ---------- categories ----------

export const CATEGORY_IDS = ["parks", "playgrounds", "splash_pads", "pools", "rinks", "community_centres", "sports", "skate_parks", "other"] as const;
export type CategoryId = (typeof CATEGORY_IDS)[number];

export const CATEGORY_LABELS: Record<CategoryId, string> = {
  parks: "Parks",
  playgrounds: "Playgrounds",
  splash_pads: "Splash pads and wading pools",
  pools: "Pools",
  rinks: "Rinks and arenas",
  community_centres: "Community centres",
  sports: "Sports fields and courts",
  skate_parks: "Skate parks",
  other: "Other leisure sites",
};

const fold = (s: string | null | undefined) => stripAccents((s ?? "").toLowerCase()).replace(/[\u2019']/g, "'").trim();

/** Facility (plateau) types → category, checked in order on the folded type (descr_type_plateau). */
const FACILITY_CATEGORY: [RegExp, CategoryId][] = [
  [/^modules? de jeux/, "playgrounds"],
  [/^(jeux? d'eau|pataugeoire)/, "splash_pads"],
  [/^piscine/, "pools"],
  [/^patinoire/, "rinks"],
  [/^skate/, "skate_parks"],
  [/^(terrain|soccer|football|gymnase|palestre)/, "sports"],
  [/^parc$/, "parks"],
];

/** Site types (descr_type_site) that put the whole site in a category. */
const SITE_CATEGORY: Record<string, CategoryId> = {
  parc: "parks",
  piscine: "pools",
  arena: "rinks",
  "centre communautaire": "community_centres",
};

/** Not places to visit: storage and parking. */
const NOT_FOR_VISITS = /^(entrepot|stationnement)\b/;

export const facilityCategory = (f: SiteFacility): CategoryId | null => {
  const t = fold(f.type);
  for (const [re, c] of FACILITY_CATEGORY) if (re.test(t)) return c;
  return null;
};

const isSchool = (s: Pick<SiteRow, "site_type">) => fold(s.site_type) === "ecole";

/**
 * The categories a site belongs to, each with the facilities that put it there.
 * - A facility type (Modules de jeux, Pataugeoire, Patinoire...) puts the site in its category.
 * - The site type puts the whole site in a category (Parc, Piscine, Aréna, Centre communautaire).
 * - A site with no category goes under "other".
 * - Schools (École: school gyms and rooms the City books) only go under "other", and only when
 *   one of their facilities can be used without booking. They are never listed as schools.
 * - Storage and parking sites are left out.
 */
export function siteCategories(site: Pick<SiteRow, "name" | "site_type" | "facilities">): Map<CategoryId, SiteFacility[]> {
  const out = new Map<CategoryId, SiteFacility[]>();
  const facilities = site.facilities;
  const useful = facilities.filter((f) => fold(f.type) !== "stationnement");
  if (NOT_FOR_VISITS.test(fold(site.name)) || (facilities.length && !useful.length)) return out;
  if (isSchool(site)) {
    const open = useful.filter((f) => f.no_booking === true);
    if (open.length) out.set("other", open);
    return out;
  }
  for (const f of useful) {
    const c = facilityCategory(f);
    if (c) out.set(c, [...(out.get(c) ?? []), f]);
  }
  const whole = SITE_CATEGORY[fold(site.site_type)];
  if (whole) out.set(whole, useful);
  if (!out.size) out.set("other", useful);
  return out;
}

/** Distinct facility types to show (plateau names when the type says only "Autre"), at most 12. */
export function facilityLabels(fs: SiteFacility[]): string[] {
  const out: string[] = [];
  for (const f of fs) {
    const t = f.type && fold(f.type) !== "autre" ? f.type : null;
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 12);
}

/**
 * Whether the facilities need a booking, from ind_sans_reserv: false when at least one can be
 * used without booking ("O"), true when every one that says so needs a booking ("N"), null when
 * the data doesn't say.
 */
export function bookable(fs: SiteFacility[]): boolean | null {
  if (fs.some((f) => f.no_booking === true)) return false;
  if (fs.some((f) => f.no_booking === false)) return true;
  return null;
}

/** "3325 Avenue des Ambassadeurs, Duvernay": the street as in the address list when the site was placed. */
export function siteAddressLabel(s: Pick<SiteRow, "civic" | "street" | "geo_street" | "ex_ville">): string | null {
  const street = s.geo_street ?? s.street;
  if (!street) return null;
  return `${s.civic !== null ? `${s.civic} ` : ""}${street}${s.ex_ville ? `, ${s.ex_ville}` : ""}`;
}

// ---------- area names ----------

export type AreaKind = "ex_ville" | "district" | "sector";
export interface AreaOption {
  kind: AreaKind;
  /** Ex-ville name, or district / sector number. */
  id: string;
  /** Ex-ville, district or sector name as published. */
  name: string;
}
export type AreaMatch =
  | { status: "found"; area: AreaOption; exact: boolean; notes: string[]; also: AreaOption[] }
  | { status: "ambiguous"; candidates: AreaOption[]; notes: string[] }
  | { status: "not_found"; reason: "other_municipality" | "whole_city" | "unknown"; name: string | null; suggestions: string[] };

/**
 * Other municipalities people may type (neighbours of Laval and large Québec cities). Only used
 * to say that the guide covers Laval only.
 */
export const OTHER_MUNICIPALITIES = [
  "Montréal", "Montréal-Nord", "Ahuntsic-Cartierville", "Saint-Laurent", "Rivière-des-Prairies", "Pierrefonds-Roxboro", "L'Île-Bizard",
  "Terrebonne", "Boisbriand", "Blainville", "Rosemère", "Bois-des-Filion", "Lorraine", "Sainte-Thérèse", "Deux-Montagnes", "Saint-Eustache",
  "Mascouche", "Repentigny", "Mirabel", "Saint-Jérôme", "Sainte-Anne-des-Plaines", "Oka", "Pointe-Calumet", "Longueuil", "Brossard",
  "Québec", "Gatineau", "Sherbrooke", "Trois-Rivières", "Lévis", "Saguenay", "Ottawa", "Toronto",
];

const NOISE_TAIL = new Set(["laval", "qc", "quebec", "canada"]);
const PREFIX = /^(?:quartier|ex ville|ancienne ville de|ancienne ville|ville de|ville|neighbourhood|neighborhood|area|municipalite de|municipalite)\s+/;
const DISTRICT_WORD = /^(?:le\s+)?(?:district electoral|electoral district|districts|district)\s+/;
const SECTOR_WORD = /^(?:le\s+)?(?:secteur d amenagement|planning sector|secteurs|secteur|sectors|sector)\s+/;
/** The kind word after the name: "Chomedey district", "Sainte-Rose secteur". */
const DISTRICT_TAIL = /\s+(?:district electoral|electoral district|district)$/;
const SECTOR_TAIL = /\s+(?:secteur d amenagement|planning sector|secteur|sector)$/;
const NUMBER = /^(?:no|n|numero|number|#)?\s*(\d{1,3})$/;

/** Allowed edit distance for a typo, by length (keys without spaces). */
const allowedEdits = (n: number) => (n < 5 ? 0 : n < 9 ? 1 : n < 15 ? 2 : 3);
const squash = (k: string) => k.replace(/ /g, "");

export const areaLabel = (a: AreaOption) =>
  a.kind === "ex_ville" ? a.name : a.kind === "district" ? `District ${a.id} ${a.name}` : `Planning sector ${a.id} ${a.name}`;
/** What to pass back as `area` to get this option. */
export const areaInput = (a: AreaOption) => (a.kind === "ex_ville" ? a.name : a.kind === "district" ? `district ${a.id}` : `sector ${a.id}`);

/**
 * Reads an area name. The rule:
 * 1. "district 12" / "secteur 3" pick that district or sector by number. A bare number is a
 *    district, except 1 to 6, which can also be a sector: then status is ambiguous.
 * 2. The name is normalised like an address (case, accents, hyphens, "St"/"Ste"), with "quartier",
 *    "ville de" and a trailing "Laval" or "QC" dropped. "district"/"secteur" before a name limits
 *    the search to that kind.
 * 3. An exact match on an ex-ville wins. The same name as a district or sector (Chomedey is all
 *    three) is listed in `also`. Without an ex-ville, a district comes before a sector.
 * 4. Otherwise the words may be part of one name ("souvenir" for Souvenir-Labelle). Several names
 *    give status ambiguous.
 * 5. Otherwise a small typo is allowed (1 edit up to 8 letters, 2 up to 14, then 3): "chomedy" is
 *    Chomedey. A tie between two names is ambiguous.
 *    In steps 4 and 5, a sector whose name lists a matched ex-ville joins that ex-ville (in `also`).
 * 6. A name of another municipality (also after a leading "Laval"), or "Laval" alone, is not_found.
 * The kind word may also come after the name ("Chomedey district"), and "Vieux-" before an
 * ex-ville name is read as that ex-ville ("Vieux-Sainte-Rose" is Sainte-Rose).
 */
export function matchArea(input: string, exVilles: string[], districts: { number: string; name: string }[], sectors: { number: string; name: string }[]): AreaMatch {
  const options: AreaOption[] = [
    ...exVilles.map((n): AreaOption => ({ kind: "ex_ville", id: n, name: n })),
    ...districts.map((d): AreaOption => ({ kind: "district", id: String(Number(d.number) || d.number), name: d.name })),
    ...sectors.map((s): AreaOption => ({ kind: "sector", id: String(Number(s.number) || s.number), name: s.name })),
  ];
  const suggestions = [...exVilles].sort((a, b) => a.localeCompare(b, "fr"));
  let t = normaliseText(input);
  let only: AreaKind | null = null;
  if (DISTRICT_WORD.test(t)) {
    only = "district";
    t = t.replace(DISTRICT_WORD, "");
  } else if (SECTOR_WORD.test(t)) {
    only = "sector";
    t = t.replace(SECTOR_WORD, "");
  } else if (DISTRICT_TAIL.test(t)) {
    only = "district";
    t = t.replace(DISTRICT_TAIL, "");
  } else if (SECTOR_TAIL.test(t)) {
    only = "sector";
    t = t.replace(SECTOR_TAIL, "");
  }
  // 1. Numbers.
  const num = t.match(NUMBER);
  if (num) {
    const n = String(Number(num[1]));
    const d = options.find((o) => o.kind === "district" && o.id === n);
    const s = options.find((o) => o.kind === "sector" && o.id === n);
    const hits = only === "district" ? [d] : only === "sector" ? [s] : [d, s];
    const found = hits.filter((x): x is AreaOption => !!x);
    if (found.length === 1) return { status: "found", area: found[0], exact: true, notes: [], also: [] };
    if (found.length > 1) return { status: "ambiguous", candidates: found, notes: [`${n} can be electoral district ${n} or planning sector ${n}`] };
    return { status: "not_found", reason: "unknown", name: null, suggestions: [...options.filter((o) => o.kind !== "ex_ville").map(areaLabel)] };
  }
  // 2. Normalise the name.
  t = t.replace(PREFIX, "");
  // Every stage of dropping a trailing "Laval" / "QC": "ile laval" (a typo of Îles-Laval) is
  // tried before "ile".
  const stages = [placeKey(t)];
  for (let toks = stages[0].split(" "); toks.length > 1 && NOISE_TAIL.has(toks[toks.length - 1]); ) {
    toks = toks.slice(0, -1);
    stages.push(toks.join(" "));
  }
  // A leading "Laval" ("Laval Montréal", "Laval, Chomedey") is tried last, so "Laval-des-Rapides"
  // and "Laval-Ouest" still match whole first.
  const last = stages[stages.length - 1];
  if (!last || last === "laval" || last === "ville laval") return { status: "not_found", reason: "whole_city", name: null, suggestions };
  for (const k of [...stages]) if (k.startsWith("laval ") && !stages.includes(k.slice(6))) stages.push(k.slice(6));
  const pool = only ? options.filter((o) => o.kind === only) : options;
  const rank = (o: AreaOption) => (o.kind === "ex_ville" ? 0 : o.kind === "district" ? 1 : 2);
  const ordered = (xs: AreaOption[]) => [...xs].sort((a, b) => rank(a) - rank(b));
  /** One option per distinct name (ex-ville first); the others with the same name. */
  const byName = (xs: AreaOption[]) => {
    const m = new Map<string, AreaOption[]>();
    for (const o of ordered(xs)) m.set(placeKey(o.name), [...(m.get(placeKey(o.name)) ?? []), o]);
    return [...m.values()];
  };
  const found = (group: AreaOption[], exact: boolean, notes: string[]): AreaMatch => ({ status: "found", area: group[0], exact, notes, also: group.slice(1) });
  /**
   * A planning sector's name lists ex-villes ("Duvernay, Saint-Vincent-de-Paul, Saint-François"):
   * a sector that lists an ex-ville found in another group joins that group (in `also`), so
   * "St-Vincent" is the ex-ville, as for an exact name.
   */
  const mergeSectors = (groups: AreaOption[][]): AreaOption[][] => {
    const out = groups.filter((g) => !g.every((o) => o.kind === "sector")).map((g) => [...g]);
    const rest: AreaOption[][] = [];
    for (const g of groups.filter((g) => g.every((o) => o.kind === "sector"))) {
      for (const sct of g) {
        const target = out.find((h) => h[0].kind === "ex_ville" && sectorExVilles(sct.name, [h[0].name]).length > 0);
        if (target) target.push(sct);
        else rest.push([sct]);
      }
    }
    return [...out, ...rest];
  };
  const readAs = (o: AreaOption) => `"${input.trim()}" read as ${areaLabel(o)}`;
  const otherKeys = new Map(OTHER_MUNICIPALITIES.map((m) => [placeKey(m), m]));

  // 3. Exact.
  for (const key of stages) {
    const exact = ordered(pool.filter((o) => placeKey(o.name) === key));
    if (exact.length) return found(exact, true, []);
  }
  // "Vieux-Sainte-Rose": the old core of an ex-ville, read as that ex-ville when the rest is
  // exactly an ex-ville name. Not for names that aren't ex-villes ("Vieux-Saint-Martin").
  for (const key of stages) {
    if (!key.startsWith("vieux ")) continue;
    const rest = key.slice(6);
    const ex = ordered(options.filter((o) => placeKey(o.name) === rest && (only ? o.kind === only : true)));
    if (ex.length && ex[0].kind === "ex_ville") return found(ex, false, [readAs(ex[0])]);
  }
  for (const key of stages) if (otherKeys.has(key)) return { status: "not_found", reason: "other_municipality", name: otherKeys.get(key)!, suggestions };

  // 4. Part of a name (whole words, in order).
  for (const key of stages) {
    if (key.replace(/ /g, "").length < 4 || key === "laval") continue;
    const partial = mergeSectors(byName(pool.filter((o) => ` ${placeKey(o.name)} `.includes(` ${key} `))));
    if (partial.length === 1) return found(partial[0], false, [readAs(partial[0][0])]);
    if (partial.length > 1) return { status: "ambiguous", candidates: partial.map((g) => g[0]), notes: [`"${input.trim()}" is part of several names`] };
  }

  // 5. Typos.
  for (const key of stages) {
    const sq = squash(key);
    const scored = [
      ...pool.map((o) => ({ o, other: null as string | null, d: levenshtein(sq, squash(placeKey(o.name))), len: squash(placeKey(o.name)).length })),
      ...(only ? [] : [...otherKeys].map(([k, m]) => ({ o: null as AreaOption | null, other: m as string | null, d: levenshtein(sq, squash(k)), len: squash(k).length }))),
    ].filter((x) => x.d <= allowedEdits(Math.min(sq.length, x.len)));
    if (!scored.length) continue;
    const best = Math.min(...scored.map((x) => x.d));
    const top = scored.filter((x) => x.d === best);
    const others = top.filter((x) => x.other !== null);
    const ours = mergeSectors(byName(top.filter((x) => x.o).map((x) => x.o!)));
    if (!ours.length && others.length) return { status: "not_found", reason: "other_municipality", name: others[0].other, suggestions };
    if (ours.length === 1 && !others.length) return found(ours[0], false, [readAs(ours[0][0])]);
    if (ours.length) return { status: "ambiguous", candidates: ours.map((g) => g[0]), notes: [`"${input.trim()}" is close to several names`] };
  }
  return { status: "not_found", reason: "unknown", name: null, suggestions };
}

/** The ex-villes named in a planning sector's name ("Sainte-Rose, Fabreville"). */
export const sectorExVilles = (sectorName: string, exVilles: string[]) => {
  const parts = new Set(sectorName.split(/\s*,\s*/).map(placeKey));
  return exVilles.filter((e) => parts.has(placeKey(e)));
};

/** True when `text` mentions `name` as whole words (case, accents and hyphens ignored). */
export const mentions = (text: string, name: string) => {
  const n = normaliseText(name);
  return !!n && ` ${normaliseText(text)} `.includes(` ${n} `);
};
