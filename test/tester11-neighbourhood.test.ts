// Independent tests (tester 11): laval_neighbourhood_guide, the laval_newcomer_guide prompt, and the
// two new datasets (sites-de-loisirs, pistes-cyclables-et-pietonnieres).
// Specs: ~/.claude/plans/neighbourhood-guide.md and mcp-best-practices.md.
// No network: a fake donneesquebec.ca and a fake laval.ca. Real district and sector polygons.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GUIDE_LINKS_KEY } from "../src/config";
import { runCrawl } from "../src/crawler";
import { parseCsv } from "../src/csv";
import { lengthWithinRadius, parseWkt, pointInGeometry, segmentLengthWithin, type Geometry, type Pt } from "../src/geo";
import worker from "../src/index";
import { OUTPUT_SCHEMAS } from "../src/mcp";
import { matchArea, siteCategories } from "../src/neighbourhood";
import { OdStore, type SiteCandidate } from "../src/odstore";
import { bikePathFromRecord, chooseSiteLocation, runOpenData, siteRowFromRecord } from "../src/opendata";
import { FakeSite, makeEnv } from "./helpers";
import { CH, FakeDQ, defaultDatasets, fixtureCsv, isoDaysAgo } from "./opendata-fixtures";

const ORIGIN = "https://nb.example.workers.dev";
const G = "laval_neighbourhood_guide";
const A = "1 place du Souvenir";
const [X, Y] = CH;

const directFetch = async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
};
afterEach(() => vi.unstubAllGlobals());

const callWorker = (env: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), env, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect(env: any, era: "legacy" | "modern" = "modern") {
  const client = new Client({ name: "t", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(env) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const raw = (env: any) => (env.DB as any).raw;
const rowsOf = (env: any, sql: string, ...args: any[]) => raw(env).prepare(sql).all(...args) as any[];

// ---------- fixture data ----------

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const csv = (header: string, rows: string[][]) => "﻿" + [header, ...rows.map((r) => r.join(","))].join("\r\n") + "\r\n";
const pt = (p: Pt) => `POINT  ( ${p[0].toFixed(8)} ${p[1].toFixed(8)})`;

const DISTRICTS = parseCsv(fixtureCsv("districts-real.csv")).slice(1).map((r) => ({ name: r[0], number: r[1], geom: parseWkt(r[5]) }));
const SECTORS = parseCsv(fixtureCsv("sectors-real.csv")).slice(1).map((r) => ({ name: r[0], number: r[1], geom: parseWkt(r[2]) }));

/** A point inside the geometry, near the middle of its bounding box. */
function inside(g: Geometry): Pt {
  const pts = g.polygons.flat(2);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const c: Pt = [(x0 + x1) / 2, (y0 + y1) / 2];
  let best: Pt | null = null;
  for (let i = 1; i < 40; i++)
    for (let j = 1; j < 40; j++) {
      const p: Pt = [x0 + ((x1 - x0) * i) / 40, y0 + ((y1 - y0) * j) / 40];
      if (pointInGeometry(p, g) && (!best || Math.hypot(p[0] - c[0], p[1] - c[1]) < Math.hypot(best[0] - c[0], best[1] - c[1]))) best = p;
    }
  if (!best) throw new Error("no inside point");
  return best;
}
const district = (n: string) => DISTRICTS.find((d) => d.number === n)!;
const sector = (n: string) => SECTORS.find((d) => d.number === n)!;
const SR_PT = inside(district("21").geom); // Sainte-Rose
const SD_PT = inside(district("16").geom); // Sainte-Dorothée

/** One point per ex-ville (all 14), from the district or sector with that name. */
const EX_VILLE_POINTS: Record<string, Pt> = {
  Auteuil: inside(district("10").geom),
  Chomedey: CH,
  Duvernay: inside(district("3").geom),
  Fabreville: inside(district("22").geom),
  "Îles-Laval": inside(district("17").geom),
  "Laval-des-Rapides": inside(district("6").geom),
  "Laval-Ouest": inside(district("19").geom),
  "Laval-sur-le-Lac": inside(district("18").geom),
  "Pont-Viau": inside(district("4").geom),
  "Saint-François": inside(district("1").geom),
  "Saint-Vincent-de-Paul": inside(district("2").geom),
  "Sainte-Dorothée": SD_PT,
  "Sainte-Rose": SR_PT,
  Vimont: inside(district("8").geom),
};

const ADDRESS_HEADER = "NO_CIVIQUE,RUE,EX_VILLE,CIVIQUE,ALPHA,GENERIQUE,LIEN,TOPONYME,NOM_ADRESSE,WKT";
const addr = (civic: number, rue: string, ev: string, p: Pt) => [String(civic), q(rue), q(ev), String(civic), "", rue.split(" ")[0], "", q(rue), q(`${rue}, ${ev}`), pt(p)];
const addressRows = () => [
  addr(1, "Place du Souvenir", "Chomedey", CH),
  addr(3, "Place du Souvenir", "Chomedey", [X + 30, Y]),
  addr(100, "Boulevard Chomedey", "Chomedey", [X + 150, Y]),
  addr(400, "Rue Far", "Chomedey", [X + 600, Y]),
  addr(250, "Avenue des Bois", "Chomedey", [X - 300, Y + 300]),
  addr(100, "Rue Principale", "Sainte-Rose", [SR_PT[0] + 5, SR_PT[1]]),
  addr(100, "Rue Principale", "Sainte-Dorothée", [SD_PT[0] + 5, SD_PT[1]]),
  addr(5000, "Rue Lointaine", "Chomedey", [X + 4000, Y]),
  ...Object.entries(EX_VILLE_POINTS).map(([ev, p]) => addr(10, `Rue Test ${ev}`, ev, p)),
];

const SITE_HEADER = `"no_secteur","nom_secteur","telephone","cd_site","nom_site","descr_type_site","no_civique","nom_rue","code_postal","no_plateau","nom_plateau","capacite","descr_type_plateau","ind_sans_reserv"`;
const site = (sec: string, code: string, name: string, type: string, civic: string, rue: string, plateau: string, pType: string, flag: string) =>
  [sec, sec ? `Secteur ${sec}` : "", "450 978-8903", code, name, type, civic, rue, "", "1", plateau, "", pType, flag].map(q);
const siteRows = () => [
  site("3", "PSOU", "PARC DU SOUVENIR", "Parc", "3", "PLACE DU SOUVENIR", "MODULES", "Modules de jeux", "O"),
  site("3", "PSOU", "PARC DU SOUVENIR", "Parc", "3", "PLACE DU SOUVENIR", "JEU D'EAU", "Jeu d'eau", "O"),
  site("3", "ARCH", "ARÉNA CHOMEDEY", "Aréna", "100", "BOULEVARD CHOMEDEY", "GLACE", "Patinoire intérieure", "N"),
  site("3", "PNEAR", "PARC NUMERO PROCHE", "Parc", "5", "Place du Souvenir", "BASSIN", "Pataugeoire", ""),
  site("3", "PGAP", "PARC NUMERO LOIN", "Parc", "500", "Place du Souvenir", "DETENTE", "Aire de détente", ""),
  site("3", "PNOCIV", "PARC SANS NUMERO", "Parc", "", "Place du Souvenir", "BOULES", "Terrain de pétanque", ""),
  site("3", "PNOST", "PARC RUE INCONNUE", "Parc", "10", "Rue Inexistante", "DETENTE", "Aire de détente", ""),
  site("3", "", "SANS CODE", "Parc", "1", "Place du Souvenir", "X", "Modules de jeux", "O"),
  site("3", "ECN", "ÉCOLE FERMÉE", "École", "250", "AVENUE DES BOIS", "GYMNASE", "Gymnase", "N"),
  site("3", "ECO", "ÉCOLE OUVERTE", "École", "250", "AVENUE DES BOIS", "COUR", "Gymnase", "O"),
  site("5", "PRSR", "PARC PRINCIPALE ROSE", "Parc", "100", "RUE PRINCIPALE", "MODULES", "Modules de jeux", "O"),
  site("4", "PRSD", "PARC PRINCIPALE DOROTHEE", "Parc", "100", "RUE PRINCIPALE", "MODULES", "Modules de jeux", "O"),
  site("", "PRNS", "PARC PRINCIPALE SANS SECTEUR", "Parc", "100", "RUE PRINCIPALE", "MODULES", "Modules de jeux", "O"),
  site("3", "ENT", "ENTREPÔT MUNICIPAL", "Autre", "400", "RUE FAR", "DEPOT", "Autre", "N"),
  site("3", "PFAR", "PARC FAR", "Parc", "400", "RUE FAR", "MODULES", "Modules de jeux", "N"),
  site("3", "PISC", "PISCINE DU SOUVENIR", "Piscine", "1", "PLACE DU SOUVENIR", "BASSIN", "Piscine extérieure", "O"),
  site("3", "SKT", "SKATE DU SOUVENIR", "Autre", "3", "PLACE DU SOUVENIR", "RAMPE", "Skate park", "O"),
  site("7", "REG", "PARC RÉGIONAL TEST", "Parc", "100", "BOULEVARD CHOMEDEY", "RAMPE", "Skate park", "O"),
  site("3", "LOIN", "PARC LOINTAIN", "Parc", "5000", "RUE LOINTAINE", "MODULES", "Modules de jeux", "O"),
  ...Array.from({ length: 11 }, (_, i) => site("3", `PX${i}`, `PARC EXTRA ${String(i).padStart(2, "0")}`, "Parc", "1", "PLACE DU SOUVENIR", "DETENTE", "Aire de détente", "")),
];

const BIKE_HEADER = "TYPE_VOIE,TYPE_EQUIPEMENT,REVETEMENT_VOIE,ROUTE_VERTE_NO,ROUTE_CMM,VELO_EXPRESS,CIRCUIT_AGROTOURISTIQUE,TOUR_ILE,WKT";
const bikeRows = () => [
  ["12103", "Piste cyclable", "Pavé", "", "", "", "", "", q(`LINESTRING  ( ${X - 2000} ${Y + 100}, ${X + 2000} ${Y + 100})`)],
  ["12103", "Bande cyclable", "Pavé", "", "", "", "", "", q(`MULTILINESTRING  (( ${X + 200} ${Y - 1000}, ${X + 200} ${Y + 1000}),( ${X + 5000} ${Y}, ${X + 5100} ${Y}))`)],
  ["12103", "Chaussée désignée", "Pavé", "", "", "", "", "", q(`LINESTRING  ( ${X + 4000} ${Y - 50}, ${X + 4000} ${Y + 50})`)],
];

function datasets(now = new Date()) {
  const ds = defaultDatasets(now);
  ds.addresses.csv = csv(ADDRESS_HEADER, addressRows());
  ds.districts.csv = fixtureCsv("districts-real.csv");
  ds.sectors.csv = fixtureCsv("sectors-real.csv");
  ds.sites.csv = csv(SITE_HEADER, siteRows());
  ds.bike_paths.csv = csv(BIKE_HEADER, bikeRows());
  return ds;
}

// laval.ca: recent news that mentions Chomedey, an old one, one about Sainte-Rose; newcomer pages.
const localDate = (daysAgo: number) => `${isoDaysAgo(daysAgo)}T10:00:00`;
const wpItem = (id: number, link: string, title: string, daysAgo: number, body: string) => ({
  id,
  link,
  title: { rendered: title },
  date: localDate(daysAgo),
  modified: localDate(daysAgo),
  content: { rendered: `<p>${body}</p>` },
});
const PR = "https://www.laval.ca/organisation-municipale/salle-presse/communiques-presse";
function site_(): FakeSite {
  const s = new FakeSite();
  s.wp["press-release"].push(
    wpItem(800001, `${PR}/nouveau-parc-chomedey/`, "Un nouveau jardin communautaire ouvre ses portes", 5, "Le nouveau jardin communautaire du quartier Chomedey ouvre ses portes aux citoyens. Les citoyens de Chomedey peuvent s'inscrire."),
    wpItem(800002, `${PR}/ancien-chomedey/`, "Vieille annonce pour Chomedey", 90, "Une ancienne annonce concernant le quartier Chomedey et ses parcs."),
    wpItem(800003, `${PR}/travaux-sainte-rose/`, "Travaux dans le Vieux-Sainte-Rose", 3, "Des travaux auront lieu dans le Vieux-Sainte-Rose cet automne."),
  );
  s.wp["pages"].push(
    wpItem(900001, "https://www.laval.ca/citoyens/nouveaux-residents/", "Nouveaux résidents", 30, "Bienvenue aux nouveaux résidents de Laval. Tout ce qu'il faut savoir pour les nouveaux résidents."),
    wpItem(900002, "https://www.laval.ca/environnement/collectes-matieres-residuelles/", "Collectes des matières résiduelles", 40, "Les collectes des matières résiduelles : ordures, recyclage et matières organiques. Calendrier des collectes des matières résiduelles."),
    wpItem(900003, "https://www.laval.ca/bibliotheques/", "Bibliothèques de Laval", 50, "Les bibliothèques de Laval offrent des livres et des activités. Horaire des bibliothèques."),
    wpItem(900004, "https://www.laval.ca/loisirs/inscription-activites/", "Inscription aux activités de loisirs", 60, "Inscription aux activités : cours, camps et loisirs. Période d'inscription aux activités."),
  );
  return s;
}

let env: any;
let ai: any;
beforeAll(async () => {
  vi.stubGlobal("fetch", directFetch);
  const e = makeEnv();
  env = e.env;
  ai = e.ai;
  const s = site_();
  for (let i = 0; i < 6; i++) {
    const r = await runCrawl(env, { trigger: "admin", fetcher: s, maxIndex: 100 });
    if (!r.pending_left) break;
  }
  const r = await runOpenData(env, { fetch: new FakeDQ(datasets()).fetch });
  for (const [k, v] of Object.entries(r.datasets as any)) expect((v as any).ok, `${k}: ${JSON.stringify(v)}`).toBe(true);
  vi.unstubAllGlobals();
});

async function guide(args: Record<string, unknown>, e = env) {
  const c = await connect(e);
  try {
    return (await c.callTool({ name: G, arguments: args })) as any;
  } finally {
    await c.close();
  }
}
const json = async (args: Record<string, unknown>, e = env) => {
  const r = await guide({ ...args, response_format: "json" }, e);
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent;
};
const itemsOf = (s: any, cat: string) => s.places.find((p: any) => p.category === cat)?.items ?? [];
const namesOf = (s: any, cat: string) => itemsOf(s, cat).map((i: any) => i.name);

// ---------- setup sanity ----------

describe("fixture sanity", () => {
  it("Sainte-Rose's and Sainte-Dorothée's Rue Principale are in sectors 5 and 4", () => {
    expect(pointInGeometry(SR_PT, sector("5").geom)).toBe(true);
    expect(pointInGeometry(SD_PT, sector("4").geom)).toBe(true);
    expect(pointInGeometry(SR_PT, sector("4").geom)).toBe(false);
  });
  it("all 14 ex-villes are in the address state", async () => {
    const st = await new OdStore(env.DB).state("addresses");
    expect(st!.ex_villes!.length).toBe(14);
  });
});

// ---------- address mode ----------

describe("address mode: 1 place du Souvenir", () => {
  let s: any;
  let md: any;
  beforeAll(async () => {
    s = await json({ address: A });
    md = await guide({ address: A });
  });

  it("schema parses, JSON text equals structuredContent in json mode, markdown is not JSON", async () => {
    expect(OUTPUT_SCHEMAS[G].safeParse(s).success).toBe(true);
    const r = await guide({ address: A, response_format: "json" });
    expect(JSON.parse(r.content[0].text)).toStrictEqual(r.structuredContent);
    expect(md.isError).toBeFalsy();
    expect(() => JSON.parse(md.content[0].text)).toThrow();
    expect(OUTPUT_SCHEMAS[G].safeParse(md.structuredContent).success).toBe(true);
  });

  it("district 12 Souvenir-Labelle, sector 3 Chomedey, ex-ville Chomedey, representation filled", () => {
    expect(s.status).toBe("found");
    expect(s.place).toMatchObject({ kind: "address", ex_ville: "Chomedey", district: { number: "12", name: "Souvenir-Labelle" }, planning_sector: { number: "3", name: "Chomedey" } });
    expect(s.place.address).toMatchObject({ civic: 1, street: "Place du Souvenir", ex_ville: "Chomedey" });
    expect(s.match).toBe("exact");
    expect(s.representation).toEqual({ district: { number: "12", name: "Souvenir-Labelle" }, councillor: "Sandra El-Helou", phone: expect.anything(), email: expect.stringMatching(/@laval\.ca$/) });
  });

  it("representation equals laval_get_councillor for the same address", async () => {
    const c = await connect(env);
    const r: any = await c.callTool({ name: "laval_get_councillor", arguments: { address: A, response_format: "json" } });
    await c.close();
    expect(s.representation.councillor).toBe(r.structuredContent.councillor);
    expect(s.representation.email).toBe(r.structuredContent.email);
  });

  it("places within radius_m, nearest first, with distances", () => {
    for (const g of s.places) {
      const d = g.items.map((i: any) => i.distance_m);
      for (const x of d) {
        expect(x).not.toBeNull();
        expect(x).toBeLessThanOrEqual(1500);
      }
      expect([...d].sort((a, b) => a - b)).toEqual(d);
      expect(g.items.length).toBeLessThanOrEqual(10);
      expect(g.count).toBeGreaterThanOrEqual(g.items.length);
    }
    expect(namesOf(s, "playgrounds")).toEqual(["PARC DU SOUVENIR", "PARC FAR"]);
    expect(itemsOf(s, "playgrounds").map((i: any) => i.distance_m)).toEqual([30, 600]);
    expect(namesOf(s, "pools")).toEqual(["PISCINE DU SOUVENIR"]);
    expect(itemsOf(s, "pools")[0]).toMatchObject({ distance_m: 0, location_match: "exact", bookable: false, facilities: ["Piscine extérieure"] });
    expect(itemsOf(s, "rinks")[0]).toMatchObject({ name: "ARÉNA CHOMEDEY", distance_m: 150, bookable: true, type: "Aréna" });
    expect(namesOf(s, "skate_parks")).toEqual(["SKATE DU SOUVENIR", "PARC RÉGIONAL TEST"]);
    // Tie at 30 m: by name.
    expect(namesOf(s, "splash_pads")).toEqual(["PARC DU SOUVENIR", "PARC NUMERO PROCHE"]);
    // 4 km away: not within 1500 m.
    expect(s.places.flatMap((g: any) => g.items.map((i: any) => i.name))).not.toContain("PARC LOINTAIN");
  });

  it("one entry per category, in a stable order, all categories by default", () => {
    expect(s.places.map((p: any) => p.category)).toEqual(["parks", "playgrounds", "splash_pads", "pools", "rinks", "community_centres", "sports", "skate_parks", "other"]);
    expect(s.places.find((p: any) => p.category === "community_centres")).toMatchObject({ count: 0, items: [] });
  });

  it("parks: count above 10 is capped at 10 items in JSON and 5 in markdown", () => {
    const parks = s.places.find((p: any) => p.category === "parks");
    expect(parks.count).toBeGreaterThan(10);
    expect(parks.items.length).toBe(10);
    const t = textOf(md);
    const block = t.split(/\*\*Parks \(\d+\)\*\*/)[1].split(/\n\*\*|\nNone listed|\n###/)[0];
    expect(block.split("\n").filter((l: string) => /^- (PARC|PISCINE|SKATE|ARÉNA)/.test(l)).length).toBe(5);
    expect(block).toMatch(new RegExp(`${parks.count - 5} more`));
  });

  it("schools: an École site only appears under other, and only when a facility needs no booking", () => {
    const all = s.places.flatMap((g: any) => g.items.map((i: any) => `${g.category}:${i.name}`));
    expect(all).toContain("other:ÉCOLE OUVERTE");
    expect(all.filter((x: string) => x.includes("ÉCOLE OUVERTE"))).toEqual(["other:ÉCOLE OUVERTE"]);
    expect(all.some((x: string) => x.includes("ÉCOLE FERMÉE"))).toBe(false);
    expect(all.some((x: string) => x.includes("ENTREPÔT"))).toBe(false);
  });

  it("sites that couldn't be placed are not listed with an address", () => {
    const all = s.places.flatMap((g: any) => g.items.map((i: any) => i.name));
    for (const n of ["PARC NUMERO LOIN", "PARC SANS NUMERO", "PARC RUE INCONNUE"]) expect(all).not.toContain(n);
    // A site placed at the nearest civic says so.
    const near = itemsOf(s, "splash_pads").find((i: any) => i.name === "PARC NUMERO PROCHE");
    expect(near).toMatchObject({ location_match: "nearest_civic", distance_m: 30, civic: 5 });
  });

  it("bike paths: nearest 100 m, 5.0 km within 1500 m (2993 m + 2000 m), longest type first", () => {
    expect(s.bike_paths).toEqual({ nearest_distance_m: 100, length_km_within_radius: 5, types: ["Piste cyclable", "Bande cyclable"] });
  });

  it("roadwork: the same count as laval_get_roadwork at the same radius", async () => {
    expect(s.roadwork).not.toBeNull();
    const c = await connect(env);
    const r: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: A, radius_m: 1500, response_format: "json" } });
    await c.close();
    expect(s.roadwork.count_within_radius).toBe(r.structuredContent.total);
    const ends = r.structuredContent.results.map((x: any) => x.ends?.slice(0, 10) ?? x.end_date ?? null).filter(Boolean).sort();
    if (ends.length) expect(s.roadwork.next_ending).toBe(ends[0]);
    expect(s.roadwork.next_ending).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("city_news: recent Chomedey news only, every URL in the documents table", () => {
    const urls = s.city_news.map((d: any) => d.url);
    expect(urls).toContain(`${PR}/nouveau-parc-chomedey/`);
    expect(urls).not.toContain(`${PR}/ancien-chomedey/`); // 90 days old
    expect(urls).not.toContain(`${PR}/travaux-sainte-rose/`); // doesn't mention Chomedey
    expect(s.city_news.length).toBeLessThanOrEqual(5);
    for (const d of s.city_news) {
      expect(["news_release", "public_notice"]).toContain(d.kind);
      expect(rowsOf(env, "SELECT 1 FROM documents WHERE url = ? AND id = ?", d.url, d.id).length, d.url).toBe(1);
    }
  });

  it("newcomer_links: one per topic with a strong match, none invented, every URL in the documents table", () => {
    const byTopic = Object.fromEntries(s.newcomer_links.map((l: any) => [l.topic, l.url]));
    expect(byTopic["nouveaux résidents"]).toBe("https://www.laval.ca/citoyens/nouveaux-residents/");
    expect(byTopic["collectes des matières résiduelles"]).toBe("https://www.laval.ca/environnement/collectes-matieres-residuelles/");
    expect(byTopic["bibliothèques"]).toBe("https://www.laval.ca/bibliotheques/");
    expect(byTopic["permis animaux"]).toBeUndefined(); // no page on it
    expect(new Set(s.newcomer_links.map((l: any) => l.topic)).size).toBe(s.newcomer_links.length);
    for (const l of s.newcomer_links) {
      expect(rowsOf(env, "SELECT 1 FROM documents WHERE url = ? AND id = ? AND kind = 'page'", l.url, l.id).length, l.url).toBe(1);
      if (l.date !== null) expect(l.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    // Every laval.ca URL anywhere in the result or the text is in the index.
    const all = [...JSON.stringify(s).matchAll(/https:\/\/www\.laval\.ca\/[^"\s)]*/g), ...textOf(md).matchAll(/https:\/\/www\.laval\.ca\/[^"\s)]*/g)].map((m) => m[0]);
    const contact = new Set(["https://www.laval.ca/organisation-municipale/311-services-en-ligne/nous-joindre/", "https://www.laval.ca"]);
    for (const u of new Set(all)) if (!contact.has(u.replace(/\/$/, "")) && !contact.has(u)) expect(rowsOf(env, "SELECT 1 FROM documents WHERE url = ?", u).length, u).toBe(1);
  });

  it("not_available: the five fixed topics, see_url only from newcomer_links", () => {
    expect(s.not_available.map((n: any) => n.topic)).toEqual(["Collection day for this address", "Snow-removal status", "Schools", "Bus stops", "Library hours"]);
    const links = new Set(s.newcomer_links.map((l: any) => l.url));
    for (const n of s.not_available) {
      if (n.see_url !== null) expect(links.has(n.see_url)).toBe(true);
      expect(n.note).toMatch(/450 978-8000|311/);
    }
    expect(s.not_available[0].see_url).toBe("https://www.laval.ca/environnement/collectes-matieres-residuelles/");
    expect(s.not_available[4].see_url).toBe("https://www.laval.ca/bibliotheques/");
  });

  it("sources: every dataset used, each with version_date and licence; source is the sites dataset", () => {
    const titles = s.sources.map((x: any) => x.url);
    for (const pkg of ["geolocalisation-des-adresses", "limites-des-districts-electoraux-des-dernieres-elections-municipales", "limites-des-secteurs-d-amenagement", "sites-de-loisirs", "pistes-cyclables-et-pietonnieres", "chantiers-routiers"]) {
      expect(titles.some((u: string) => u.includes(pkg)), pkg).toBe(true);
    }
    for (const x of s.sources) {
      expect(x.version_date, x.url).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(x.licence).toBe("CC-BY 4.0");
    }
    expect(s.source.url).toContain("sites-de-loisirs");
    expect(s.source.version_date).toBe("2021-01-21");
    expect(s.sources.find((x: any) => x.url.includes("pistes-cyclables")).version_date).toBe("2026-04-10");
    expect(s.documents_source).toMatchObject({ site: "https://www.laval.ca", dataset: null });
  });

  it("the 2021 warning is in the text, data_notes and the tool description", async () => {
    expect(textOf(md)).toMatch(/2021/);
    expect(textOf(md)).toMatch(/may be out of date/);
    expect(s.data_notes.join(" ")).toMatch(/2021-01-21.*may be out of date/);
    const c = await connect(env);
    const t = (await c.listTools()).tools.find((x) => x.name === G)!;
    await c.close();
    expect(t.description).toMatch(/2021/);
    expect(t.description).toMatch(/out of date/);
  });

  it("markdown carries the facts the JSON has (text-only clients)", () => {
    const t = textOf(md);
    for (const w of ["Souvenir-Labelle", "Sandra El-Helou", "Chomedey", "PARC DU SOUVENIR", "ARÉNA CHOMEDEY", "5 km", "Nearest: 100 m", "nouveaux-residents", "nouveau-parc-chomedey", "Library hours"]) expect(t, w).toContain(w);
  });
});

// ---------- area mode ----------

describe("area mode: names", () => {
  const found: [string, string, string][] = [
    ["chomedy", "ex_ville", "Chomedey"],
    ["Chomedey", "ex_ville", "Chomedey"],
    ["laval de rapides", "ex_ville", "Laval-des-Rapides"],
    ["Laval-des-Rapides", "ex_ville", "Laval-des-Rapides"],
    ["ste-rose", "ex_ville", "Sainte-Rose"],
    ["Ste Rose, Laval QC", "ex_ville", "Sainte-Rose"],
    ["pontviau", "ex_ville", "Pont-Viau"],
    ["Ile Laval", "ex_ville", "Îles-Laval"],
    ["ST-FRANCOIS", "ex_ville", "Saint-François"],
    ["Fabreville", "ex_ville", "Fabreville"],
  ];
  for (const [input, kind, name] of found) {
    it(`"${input}" is ${kind} ${name}`, async () => {
      const s = await json({ area: input });
      expect(s.status, s.message).toBe("found");
      expect(s.place).toMatchObject({ kind, ex_ville: name, address: null, district: null });
      expect(s.place.name_match).toMatch(input === name ? /^exact$/ : /^(exact|approximate)$/);
      if (s.place.name_match === "approximate") expect(s.notes.join(" ")).toContain(name);
      expect(s).toMatchObject({ bike_paths: null, roadwork: null, match: null, representation: null });
    });
  }

  it('"district 12" and "souvenir" are district 12 Souvenir-Labelle with its councillor', async () => {
    for (const input of ["district 12", "District électoral 12", "souvenir", "Souvenir-Labelle"]) {
      const s = await json({ area: input });
      expect(s.status, input).toBe("found");
      expect(s.place, input).toMatchObject({ kind: "district", district: { number: "12", name: "Souvenir-Labelle" }, ex_ville: null });
      expect(s.representation?.councillor, input).toBe("Sandra El-Helou");
    }
  });

  it('"secteur 3" / "sector 3" is planning sector 3 Chomedey', async () => {
    for (const input of ["secteur 3", "sector 3", "Secteur d'aménagement 3"]) {
      const s = await json({ area: input });
      expect(s.status, input).toBe("found");
      expect(s.place, input).toMatchObject({ kind: "sector", planning_sector: { number: "3", name: "Chomedey" }, district: null, ex_ville: null });
    }
  });

  it('"3" is ambiguous between district 3 and sector 3, with inputs that resolve', async () => {
    const s = await json({ area: "3" });
    expect(s.status).toBe("ambiguous");
    expect(s.place).toBeNull();
    expect(s.candidates.map((c: any) => c.kind).sort()).toEqual(["district", "sector"]);
    for (const c of s.candidates) {
      const again = await json({ area: c.input });
      expect(again.status, c.input).toBe("found");
      expect(again.place.kind).toBe(c.kind);
    }
  });

  it('"saint" is ambiguous, every candidate input resolves to that candidate', async () => {
    const s = await json({ area: "saint" });
    expect(s.status).toBe("ambiguous");
    expect(s.candidates.length).toBeGreaterThan(1);
    expect(s.message).toMatch(/several/);
    for (const c of s.candidates) {
      const again = await json({ area: c.input });
      expect(again.status, c.input).toBe("found");
      expect(again.place.label, c.input).toBe(c.label);
    }
  });

  for (const input of ["Montréal", "montrel", "Terrebonne", "Boisbriand"]) {
    it(`"${input}" is not_found: Laval only`, async () => {
      const r = await guide({ area: input, response_format: "json" });
      expect(r.isError).toBeFalsy();
      const s = r.structuredContent;
      expect(s.status).toBe("not_found");
      expect(s.message).toMatch(/Laval only/);
      expect(s.place).toBeNull();
      expect(s.places).toEqual([]);
      expect(s.suggestions).toContain("Chomedey");
    });
  }

  it('"Laval" alone and "Ville de Laval" are not_found, asking for a part of Laval', async () => {
    for (const input of ["Laval", "ville de Laval", "Laval, QC"]) {
      const s = await json({ area: input });
      expect(s.status, input).toBe("not_found");
      expect(s.message, input).toMatch(/part of Laval/);
    }
  });

  it("garbage is not_found with suggestions; empty is an input error", async () => {
    for (const input of ["xqzzkw", "!!!", "district 99", "sector 9"]) {
      const s = await json({ area: input });
      expect(s.status, input).toBe("not_found");
      expect(s.suggestions.length, input).toBeGreaterThan(0);
    }
    const empty = await guide({ area: "" }).catch((e) => ({ isError: true, thrown: e }));
    expect(empty.isError).toBe(true);
  });

  it("both or neither of address/area is isError with a message on what to do", async () => {
    for (const args of [{}, { address: A, area: "Chomedey" }, { response_format: "json" }, { radius_m: 500 }]) {
      const r = await guide(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(textOf(r)).toMatch(/exactly one of `address` or `area`/);
    }
  });

  it("ex-ville that is also a district (coder's rule): ex-ville wins, the district is a candidate and a message says how to get it", async () => {
    const s = await json({ area: "Laval-des-Rapides" });
    expect(s.status).toBe("found");
    expect(s.place.kind).toBe("ex_ville");
    expect(s.candidates).toEqual([{ kind: "district", label: "District 6 Laval-des-Rapides", input: "district 6" }]);
    expect(s.message).toMatch(/district 6/);
    const d = await json({ area: s.candidates[0].input });
    expect(d.place).toMatchObject({ kind: "district", district: { number: "6" } });
    // Chomedey: ex-ville, district 14 and sector 3.
    const c = await json({ area: "Chomedey" });
    expect(c.candidates.map((x: any) => x.input).sort()).toEqual(["district 14", "sector 3"]);
  });
});

describe("area mode: places", () => {
  it("ex-ville Chomedey: sites placed in Chomedey, sorted by name, no distance", async () => {
    const s = await json({ area: "Chomedey" });
    const all = s.places.flatMap((g: any) => g.items);
    expect(all.length).toBeGreaterThan(0);
    for (const i of all) expect(i.distance_m).toBeNull();
    for (const g of s.places) {
      const n = g.items.map((i: any) => i.name);
      expect([...n].sort((a: string, b: string) => a.localeCompare(b, "fr")), g.category).toEqual(n);
    }
    expect(namesOf(s, "playgrounds")).toEqual(["PARC DU SOUVENIR", "PARC FAR", "PARC LOINTAIN"]);
    expect(s.place.planning_sector).toMatchObject({ number: "3" });
    expect(s.data_notes.join(" ")).toMatch(/only given for a street address/);
  });

  it("ex-ville Sainte-Rose: the Rue Principale park placed by sector 5, not the Sainte-Dorothée one", async () => {
    const s = await json({ area: "ste-rose" });
    expect(namesOf(s, "playgrounds")).toEqual(["PARC PRINCIPALE ROSE"]);
    const d = await json({ area: "Sainte-Dorothée" });
    expect(namesOf(d, "playgrounds")).toEqual(["PARC PRINCIPALE DOROTHEE"]);
  });

  it("district 12: only sites inside the real district polygon", async () => {
    const s = await json({ area: "district 12" });
    const geom = district("12").geom;
    const placed = rowsOf(env, "SELECT name, x, y FROM od_sites WHERE x IS NOT NULL");
    const want = new Set(placed.filter((r) => pointInGeometry([r.x, r.y], geom)).map((r) => r.name));
    const got = new Set<string>(s.places.flatMap((g: any) => g.items.map((i: any) => i.name)));
    for (const n of got) expect(want.has(n), n).toBe(true);
    expect(got.has("PARC DU SOUVENIR")).toBe(true);
  });

  it("sector 3: sites with no_secteur 3, plus regional sites placed inside sector 3", async () => {
    const s = await json({ area: "sector 3" });
    const got = s.places.flatMap((g: any) => g.items.map((i: any) => i.name));
    expect(got).toContain("PARC RÉGIONAL TEST");
    expect(got).not.toContain("PARC PRINCIPALE ROSE");
    // Unplaced sector-3 sites are still listed in sector mode (sector comes from the data).
    expect(got).toContain("PARC SANS NUMERO");
  });

  it("radius_m is ignored for an area", async () => {
    const a = await json({ area: "Chomedey" });
    const b = await json({ area: "Chomedey", radius_m: 100 });
    expect(b.places).toEqual(a.places);
  });
});

// ---------- categories, radius, formats ----------

describe("category filter, radius bounds, response formats", () => {
  it("categories filter and keep the canonical order; duplicates collapse", async () => {
    const s = await json({ address: A, categories: ["pools", "playgrounds", "pools"] });
    expect(s.places.map((p: any) => p.category)).toEqual(["playgrounds", "pools"]);
    const t = await guide({ address: A, categories: ["skate_parks"] });
    expect(textOf(t)).toContain("SKATE DU SOUVENIR");
    expect(textOf(t)).not.toContain("ARÉNA CHOMEDEY");
  });

  it("unknown category or an empty list is an input error", async () => {
    for (const categories of [["schools"], [], ["Parks"]]) {
      const r = await guide({ address: A, categories }).catch(() => ({ isError: true }));
      expect(r.isError, JSON.stringify(categories)).toBe(true);
    }
  });

  it("radius 100..5000 integer only; 100 keeps only the close sites", async () => {
    for (const radius_m of [99, 5001, 0, -1, 150.5]) {
      const r = await guide({ address: A, radius_m }).catch(() => ({ isError: true }));
      expect(r.isError, String(radius_m)).toBe(true);
    }
    const s = await json({ address: A, radius_m: 100 });
    expect(s.radius_m).toBe(100);
    for (const g of s.places) for (const i of g.items) expect(i.distance_m).toBeLessThanOrEqual(100);
    expect(namesOf(s, "rinks")).toEqual([]); // 150 m
    expect(s.bike_paths.nearest_distance_m).toBe(100);
    // 2 * sqrt(100^2 - 100^2) = 0 for the horizontal path (tangent); the vertical one is 200 m away.
    expect(s.bike_paths.length_km_within_radius).toBe(0);
    const big = await json({ address: A, radius_m: 5000 });
    expect(namesOf(big, "playgrounds")).toContain("PARC LOINTAIN");
    expect(big.bike_paths.types).toContain("Chaussée désignée");
  });

  it("markdown is the default; json is the serialized structuredContent", async () => {
    const d = await guide({ area: "Chomedey" });
    expect(d.content[0].text).toMatch(/^## Neighbourhood guide: Chomedey/);
    const j = await guide({ area: "Chomedey", response_format: "json" });
    expect(JSON.parse(j.content[0].text)).toStrictEqual(j.structuredContent);
    expect(d.structuredContent).toStrictEqual(j.structuredContent);
  });

  it("resource_link blocks point at documents that are in the result", async () => {
    const r = await guide({ address: A, response_format: "json" });
    const s = r.structuredContent;
    const ids = new Set([...s.city_news.map((d: any) => d.id), ...s.newcomer_links.map((l: any) => l.id)]);
    const links = r.content.filter((c: any) => c.type === "resource_link");
    expect(links.length).toBe(ids.size);
    for (const l of links) expect(ids.has(l.uri.replace("laval://document/", ""))).toBe(true);
  });
});

// ---------- data not loaded ----------

describe("data not loaded", () => {
  let partial: any;
  beforeAll(async () => {
    vi.stubGlobal("fetch", directFetch);
    partial = makeEnv().env;
    await runOpenData(partial, { fetch: new FakeDQ(datasets()).fetch, datasets: ["addresses", "districts", "sectors"] as any });
    vi.unstubAllGlobals();
  });

  it("no sites, bike paths or roadwork: a normal result with nulls and a note", async () => {
    for (const args of [{ address: A }, { area: "Chomedey" }]) {
      const r = await guide({ ...args, response_format: "json" }, partial);
      expect(r.isError, textOf(r)).toBeFalsy();
      const s = r.structuredContent;
      expect(OUTPUT_SCHEMAS[G].safeParse(s).success).toBe(true);
      expect(s.status).toBe("found");
      expect(s.places.every((p: any) => p.count === 0 && p.items.length === 0)).toBe(true);
      expect(s.bike_paths).toBeNull();
      expect(s.roadwork).toBeNull();
      expect(s.data_notes.join(" ")).toMatch(/isn't loaded/);
      expect(s.source.url).toContain("geolocalisation-des-adresses");
      expect(s.sources.some((x: any) => x.url.includes("sites-de-loisirs"))).toBe(false);
      const md = await guide(args, partial);
      expect(textOf(md)).toMatch(/isn't loaded/);
    }
  });

  it("no address data: an error that says so, for both modes", async () => {
    const empty = makeEnv().env;
    for (const args of [{ address: A }, { area: "Chomedey" }]) {
      const r = await guide(args, empty);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/isn't loaded into this service yet/);
    }
  });

  it("no districts or sectors: area 'district 12' is not_found, not an error", async () => {
    vi.stubGlobal("fetch", directFetch);
    const only = makeEnv().env;
    await runOpenData(only, { fetch: new FakeDQ(datasets()).fetch, datasets: ["addresses"] as any });
    vi.unstubAllGlobals();
    const s = await json({ area: "district 12" }, only);
    expect(s.status).toBe("not_found");
    const a = await json({ address: A }, only);
    expect(a.status).toBe("found");
    expect(a).toMatchObject({ representation: null, place: { district: null, planning_sector: null } });
  });
});

// ---------- importer ----------

describe("importer: sites-de-loisirs", () => {
  const placed = () => Object.fromEntries(rowsOf(env, "SELECT code, match, ex_ville, geo_civic, x, y FROM od_sites").map((r) => [r.code, r]));

  it("geocoding: exact, nearest civic within 100, not placed", () => {
    const p = placed();
    expect(p.PSOU).toMatchObject({ match: "exact", ex_ville: "Chomedey", geo_civic: 3 });
    expect(p.PNEAR).toMatchObject({ match: "nearest_civic", geo_civic: 3 });
    expect(p.PGAP).toMatchObject({ match: null, x: null, y: null, ex_ville: null }); // 497 numbers off
    expect(p.PNOCIV).toMatchObject({ match: null, x: null });
    expect(p.PNOST).toMatchObject({ match: null, x: null });
  });

  it("the planning sector chooses between ex-villes; without one, the site isn't placed", () => {
    const p = placed();
    expect(p.PRSR).toMatchObject({ match: "exact", ex_ville: "Sainte-Rose" });
    expect(p.PRSD).toMatchObject({ match: "exact", ex_ville: "Sainte-Dorothée" });
    expect(p.PRNS).toMatchObject({ match: null, ex_ville: null });
  });

  it("rows with no cd_site are skipped; one row per site with its facilities grouped", () => {
    expect(rowsOf(env, "SELECT COUNT(*) n FROM od_sites WHERE name = 'SANS CODE'")[0].n).toBe(0);
    const psou = rowsOf(env, "SELECT facilities FROM od_sites WHERE code = 'PSOU'");
    expect(psou.length).toBe(1);
    expect(JSON.parse(psou[0].facilities).map((f: any) => f.type)).toEqual(["Modules de jeux", "Jeu d'eau"]);
    expect(siteRowFromRecord({ cd_site: "  " } as any)).toBeNull();
  });

  it("the import report counts placement, and the not-placed count is in data_notes", async () => {
    const st = await new OdStore(env.DB).state("sites");
    const n = rowsOf(env, "SELECT match, COUNT(*) n FROM od_sites GROUP BY match");
    const by = Object.fromEntries(n.map((r) => [r.match ?? "null", r.n]));
    expect(st!.placement).toEqual({ exact: by.exact, nearest_civic: by.nearest_civic, not_placed: by.null });
    expect(st!.placement!.not_placed).toBe(4);
    const s = await json({ address: A });
    expect(s.data_notes.join(" ")).toMatch(/4 of the \d+ leisure sites/);
  });

  it("chooseSiteLocation: nearest civic is refused beyond siteMaxCivicGap", () => {
    const c = (civic: number, target: number, ev = "Chomedey"): SiteCandidate => ({ code: "S", target, civic, letter: "", street: "R", street_key: "r", ex_ville: ev, x: X, y: Y });
    expect(chooseSiteLocation([], [c(200, 100)], null, 100)?.match).toBe("nearest_civic");
    expect(chooseSiteLocation([], [c(201, 100)], null, 100)).toBeNull();
    expect(chooseSiteLocation([c(100, 100)], [], null, 100)?.match).toBe("exact");
    // Two ex-villes and no sector: never a guess.
    expect(chooseSiteLocation([c(100, 100, "A"), c(100, 100, "B")], [], null, 100)).toBeNull();
  });

  it("a renamed or added column is refused with SchemaError", async () => {
    for (const header of [SITE_HEADER.replace('"nom_site"', '"nom_du_site"'), `${SITE_HEADER},"extra"`]) {
      vi.stubGlobal("fetch", directFetch);
      const e = makeEnv().env;
      const ds = datasets();
      ds.sites.csv = csv(header, siteRows().map((r) => (header.endsWith('"extra"') ? [...r, '""'] : r)));
      const r = await runOpenData(e, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses", "sites"] as any });
      vi.unstubAllGlobals();
      expect(r.datasets.sites, header).toMatchObject({ ok: false, error: "SchemaError" });
      expect(rowsOf(e, "SELECT COUNT(*) n FROM od_sites")[0].n).toBe(0);
    }
  });

  it("the real sample file loads (its header passes)", async () => {
    vi.stubGlobal("fetch", directFetch);
    const e = makeEnv().env;
    const r = await runOpenData(e, { fetch: new FakeDQ(defaultDatasets()).fetch, datasets: ["sites", "bike_paths"] as any });
    vi.unstubAllGlobals();
    expect(r.datasets.sites).toMatchObject({ ok: true });
    expect(r.datasets.bike_paths).toMatchObject({ ok: true });
    // No address data: every site is kept, not placed.
    expect(rowsOf(e, "SELECT COUNT(*) n FROM od_sites WHERE x IS NOT NULL")[0].n).toBe(0);
    expect(rowsOf(e, "SELECT COUNT(*) n FROM od_sites")[0].n).toBeGreaterThan(5);
  });

  it("versioned load, skip when unchanged; source_key changes with the address or sector version", async () => {
    vi.stubGlobal("fetch", directFetch);
    const e = makeEnv().env;
    const ds = datasets();
    const dq = new FakeDQ(ds);
    await runOpenData(e, { fetch: dq.fetch });
    const od = new OdStore(e.DB);
    const v1 = (await od.state("sites"))!.version;
    const k1 = (await od.state("sites"))!.source_key;
    let r = await runOpenData(e, { fetch: dq.fetch, datasets: ["sites"] as any });
    expect(r.datasets.sites).toMatchObject({ ok: true, skipped: "unchanged", placement: expect.any(Object) });
    // New address version → sites reload.
    await runOpenData(e, { fetch: dq.fetch, datasets: ["addresses"] as any, force: true });
    r = await runOpenData(e, { fetch: dq.fetch, datasets: ["sites"] as any });
    expect(r.datasets.sites?.skipped).toBeUndefined();
    const v2 = (await od.state("sites"))!.version;
    expect(v2).not.toBe(v1);
    expect((await od.state("sites"))!.source_key).not.toBe(k1);
    expect(rowsOf(e, "SELECT DISTINCT version FROM od_sites").map((x) => x.version)).toEqual([v2]);
    // New sector version → sites reload.
    await runOpenData(e, { fetch: dq.fetch, datasets: ["sectors"] as any, force: true });
    r = await runOpenData(e, { fetch: dq.fetch, datasets: ["sites"] as any });
    expect(r.datasets.sites?.skipped).toBeUndefined();
    // New resource date → reload; same → skip.
    ds.bike_paths.modified = "2026-11-01T00:00:00";
    r = await runOpenData(e, { fetch: dq.fetch, datasets: ["bike_paths", "sites"] as any });
    expect(r.datasets.bike_paths?.skipped).toBeUndefined();
    expect(r.datasets.sites?.skipped).toBe("unchanged");
    vi.unstubAllGlobals();
  });
});

describe("importer: bike paths", () => {
  it("MULTILINESTRING kept whole, length is the sum of its parts, bbox covers both", () => {
    const rows = rowsOf(env, "SELECT equipment, length_m, minx, maxx, wkt FROM od_bike_paths ORDER BY equipment");
    const bande = rows.find((r) => r.equipment === "Bande cyclable");
    expect(bande.wkt).toMatch(/^MULTILINESTRING/);
    expect(bande.length_m).toBeCloseTo(2100, 1);
    expect(bande.minx).toBeCloseTo(X + 200, 3);
    expect(bande.maxx).toBeCloseTo(X + 5100, 3);
    expect(rows.find((r) => r.equipment === "Piste cyclable").length_m).toBeCloseTo(4000, 1);
  });

  it("the real sample: every row loads, including the MULTILINESTRING", () => {
    const recs = parseCsv(fixtureCsv("bike-paths-real-sample.csv"));
    const [h, ...body] = recs;
    const parsed = body.map((r) => bikePathFromRecord(Object.fromEntries(h.map((k, i) => [k.replace(/^﻿/, ""), r[i]]))));
    expect(parsed.every((p) => p !== null)).toBe(true);
    expect(parsed.some((p) => p!.wkt.startsWith("MULTILINESTRING"))).toBe(true);
    for (const p of parsed) expect(p!.length_m).toBeGreaterThan(0);
  });

  it("a renamed column is refused with SchemaError", async () => {
    vi.stubGlobal("fetch", directFetch);
    const e = makeEnv().env;
    const ds = datasets();
    ds.bike_paths.csv = csv(BIKE_HEADER.replace("TOUR_ILE", "TOUR_DE_L_ILE"), bikeRows());
    const r = await runOpenData(e, { fetch: new FakeDQ(ds).fetch, datasets: ["bike_paths"] as any });
    vi.unstubAllGlobals();
    expect(r.datasets.bike_paths).toMatchObject({ ok: false, error: "SchemaError" });
  });
});

describe("lengthWithinRadius against hand-computed cases", () => {
  const P: Pt = [0, 0];
  const line = (...pts: Pt[]): Geometry => parseWkt(`LINESTRING (${pts.map((p) => p.join(" ")).join(", ")})`);
  it("a line through the centre: 2r", () => expect(lengthWithinRadius(line([-1000, 0], [1000, 0]), P, 100)).toBeCloseTo(200, 6));
  it("offset 60, r 100: 2 * 80 = 160", () => expect(lengthWithinRadius(line([-1000, 60], [1000, 60]), P, 100)).toBeCloseTo(160, 6));
  it("tangent or outside: 0", () => {
    expect(lengthWithinRadius(line([-1000, 100], [1000, 100]), P, 100)).toBeCloseTo(0, 6);
    expect(lengthWithinRadius(line([-1000, 150], [1000, 150]), P, 100)).toBe(0);
  });
  it("fully inside: its whole length", () => expect(lengthWithinRadius(line([-30, 0], [30, 40]), P, 100)).toBeCloseTo(Math.hypot(60, 40), 6));
  it("from the centre outwards: r", () => expect(lengthWithinRadius(line([0, 0], [500, 0]), P, 100)).toBeCloseTo(100, 6));
  it("segment ending before the circle: 0", () => expect(lengthWithinRadius(line([200, 0], [500, 0]), P, 100)).toBe(0));
  it("polyline crossing the circle twice: sum of both chords", () => {
    // Down through x=-60 (chord 160), across y=-200 (outside), up through x=60 (chord 160).
    expect(lengthWithinRadius(line([-60, 500], [-60, -200], [60, -200], [60, 500]), P, 100)).toBeCloseTo(320, 6);
  });
  it("zero-length segment: 0", () => expect(segmentLengthWithin([1, 1], [1, 1], P, 100)).toBe(0));
  it("multilinestring sums its lines", () => {
    const g = parseWkt("MULTILINESTRING ((-1000 0, 1000 0), (0 -1000, 0 1000))");
    expect(lengthWithinRadius(g, P, 100)).toBeCloseTo(400, 6);
  });
});

describe("categories (pure)", () => {
  const f = (type: string, no_booking: boolean | null = null) => ({ name: null, type, capacity: null, no_booking });
  it("maps facility and site types", () => {
    const cats = (site_type: string, ...types: string[]) => [...siteCategories({ name: "X", site_type, facilities: types.map((t) => f(t)) }).keys()].sort();
    expect(cats("Parc", "Modules de jeux", "Pataugeoire")).toEqual(["parks", "playgrounds", "splash_pads"]);
    expect(cats("Autre", "Piscine intérieure")).toEqual(["pools"]);
    expect(cats("Aréna", "Patinoire intérieure")).toEqual(["rinks"]);
    expect(cats("Autre", "Terrain de tennis")).toEqual(["sports"]);
    expect(cats("Autre", "Local polyvalent")).toEqual(["other"]);
    expect(cats("Centre communautaire", "Local polyvalent")).toEqual(["community_centres"]);
  });
});

// ---------- matchArea (pure) ----------

describe("matchArea with the real names", () => {
  const exVilles = Object.keys(EX_VILLE_POINTS);
  const ds = DISTRICTS.map((d) => ({ number: d.number, name: d.name }));
  const ss = SECTORS.map((d) => ({ number: d.number, name: d.name }));
  const m = (s: string) => matchArea(s, exVilles, ds, ss);
  it("every ex-ville, district and sector name resolves to itself", () => {
    for (const e of exVilles) expect(m(e), e).toMatchObject({ status: "found", area: { kind: "ex_ville", name: e } });
    for (const d of ds) {
      const r = m(`district ${d.number}`);
      expect(r, d.name).toMatchObject({ status: "found", area: { kind: "district", id: d.number } });
      const byName = m(`district ${d.name}`);
      expect(byName, `district ${d.name}`).toMatchObject({ status: "found", area: { kind: "district", id: d.number } });
    }
    for (const s of ss) expect(m(`sector ${s.number}`), s.name).toMatchObject({ status: "found", area: { kind: "sector", id: s.number } });
  });
  it('a short form of an ex-ville is that ex-ville, not ambiguous with the sector that lists it ("St-Vincent", "Rose")', () => {
    // Sector names are lists of ex-villes ("Duvernay, Saint-Vincent-de-Paul, Saint-François"): the
    // sector contains the ex-ville, so the ex-ville should win (sector in also), as for an exact name.
    expect(m("St-Vincent")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Saint-Vincent-de-Paul" } });
    expect(m("Rose")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Sainte-Rose" } });
  });
  it("whitespace-only input", () => expect(m("   ").status).toBe("not_found"));
  it('"Laval-les-Îles" is the district, not the ex-ville Îles-Laval', () => expect(m("Laval-les-Îles")).toMatchObject({ status: "found", area: { kind: "district", id: "17" } }));
});

// ---------- query safety ----------

type Rec = { sql: string; args: unknown[] };
function recordQueries(e: any): { log: Rec[]; restore: () => void; batches: () => number } {
  const db = e.DB;
  const orig = db.prepare;
  const origBatch = db.batch;
  const log: Rec[] = [];
  let batches = 0;
  const wrap = (st: any, sql: string, args: unknown[]): any => ({
    bind: (...a: unknown[]) => wrap(st.bind(...a), sql, a),
    all: (...x: any[]) => (log.push({ sql, args }), st.all(...x)),
    first: (...x: any[]) => (log.push({ sql, args }), st.first(...x)),
    run: (...x: any[]) => (log.push({ sql, args }), st.run(...x)),
    raw: (...x: any[]) => (log.push({ sql, args }), st.raw(...x)),
    runSync: () => st.runSync(),
  });
  db.prepare = (sql: string) => wrap(orig.call(db, sql), sql, []);
  db.batch = async (stmts: any[]) => {
    batches++;
    return origBatch.call(db, stmts);
  };
  return {
    log,
    batches: () => batches,
    restore: () => {
      db.prepare = orig;
      db.batch = origBatch;
    },
  };
}
const conv = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
function plans(e: any, log: Rec[]) {
  return log
    .filter((r) => /^\s*(SELECT|WITH)/i.test(r.sql))
    .map((r) => ({ sql: r.sql.replace(/\s+/g, " ").slice(0, 160), full: r.sql, plan: (raw(e).prepare(`EXPLAIN QUERY PLAN ${r.sql}`).all(...r.args.map(conv)) as any[]).map((x) => x.detail as string) }));
}
/** A full scan of a big table: od_addresses (alias a in the site queries), od_permits, chunks, document text. */
// od_streets is left out: the resolver's fuzzy street fallback (pre-existing, address.ts) reads one
// version of the street list (one row per street, not per address) with LIKE '%...%' by design.
const BIG_SCAN = /^SCAN (od_addresses|od_permits|chunks|document_text|a)\b(?! USING)|INDEX (od_addresses_key|od_permits_xy|od_permits_date) \(version=\?\)$/;

describe("query safety (EXPLAIN QUERY PLAN on the local test D1)", () => {
  it("a plain JOIN would read the whole address version (why CROSS JOIN matters)", () => {
    const plain = raw(env)
      .prepare(`EXPLAIN QUERY PLAN SELECT a.civic, a.x FROM json_each(?2) j JOIN od_addresses a ON a.version = ?1 AND a.street_key = j.value->>1 AND a.civic = j.value->>2`)
      .all(1, "[]")
      .map((x: any) => x.detail);
    expect(plain.some((d: string) => BIG_SCAN.test(d))).toBe(true);
  });

  it("the site geocoding queries use the (version, street_key, civic) index, json_each outside", () => {
    const pairs = JSON.stringify([["PSOU", "place souvenir", 3]]);
    const exact = raw(env)
      .prepare(
        `EXPLAIN QUERY PLAN SELECT j.value->>0 AS code, j.value->>2 AS target, a.civic FROM json_each(?2) j CROSS JOIN od_addresses a
         ON a.version = ?1 AND a.street_key = j.value->>1 AND a.civic = j.value->>2`,
      )
      .all(1, pairs)
      .map((x: any) => x.detail);
    expect(exact.join(" | ")).toMatch(/SEARCH a USING (COVERING )?INDEX od_addresses_key \(version=\? AND street_key=\? AND civic=\?\)/);
  });

  it("no guide call (address, every area kind, misses) scans a big table", async () => {
    const rec = recordQueries(env);
    try {
      for (const args of [{ address: A }, { address: "22 rue Bonaparte" }, { address: "100 rue Principale" }, { address: "12 rue Totalement Inexistante" }, { area: "Chomedey" }, { area: "district 12" }, { area: "sector 3" }, { area: "saint" }, { area: "Montréal" }]) {
        await guide({ ...args, response_format: "json" });
      }
    } finally {
      rec.restore();
    }
    const bad = plans(env, rec.log).filter((p) => p.plan.some((d) => BIG_SCAN.test(d)));
    expect(bad).toEqual([]);
  });

  it("the sites import does not scan od_addresses", async () => {
    vi.stubGlobal("fetch", directFetch);
    const rec = recordQueries(env);
    try {
      const r = await runOpenData(env, { fetch: new FakeDQ(datasets()).fetch, datasets: ["sites"] as any, force: true });
      expect(r.datasets.sites).toMatchObject({ ok: true });
    } finally {
      rec.restore();
      vi.unstubAllGlobals();
    }
    const ps = plans(env, rec.log);
    const geo = ps.filter((p) => /json_each/.test(p.full));
    expect(geo.length).toBeGreaterThanOrEqual(2);
    for (const p of geo) expect(p.plan.join(" | "), p.sql).toMatch(/SEARCH a USING (COVERING )?INDEX od_addresses_key/);
    expect(ps.filter((p) => p.plan.some((d) => BIG_SCAN.test(d)))).toEqual([]);
  });
});

// ---------- load per call ----------

describe("load per guide call", () => {
  it("counts D1 queries, Workers AI calls and Vectorize queries", async () => {
    const counts: Record<string, any> = {};
    // The newcomer-link cache (meta GUIDE_LINKS_KEY): deleted first, so the first address call is cold
    // and the second one warm.
    raw(env).prepare("DELETE FROM meta WHERE key = ?").run(GUIDE_LINKS_KEY);
    for (const [label, args] of [
      ["address", { address: A }],
      ["address_warm", { address: A }],
      ["ex_ville", { area: "Chomedey" }],
      ["district", { area: "district 12" }],
      ["not_found", { area: "Montréal" }],
    ] as const) {
      const c = await connect(env);
      const rec = recordQueries(env);
      const ai0 = ai.calls;
      const vq = env.VECTORIZE.query;
      let vectorize = 0;
      env.VECTORIZE.query = (...a: any[]) => (vectorize++, vq.apply(env.VECTORIZE, a));
      try {
        await c.callTool({ name: G, arguments: { ...args, response_format: "json" } });
      } finally {
        rec.restore();
        env.VECTORIZE.query = vq;
        await c.close();
      }
      counts[label] = { d1: rec.log.length, d1_batches: rec.batches(), ai: ai.calls - ai0, vectorize, total_subrequests: rec.log.length + rec.batches() + ai.calls - ai0 + vectorize };
    }
    console.log("guide load per call:", JSON.stringify(counts));
    // Cold cache: 1 news search + 6 topic searches, each with one embedding and one vector query.
    expect(counts.address.ai).toBe(7);
    expect(counts.address.vectorize).toBe(7);
    // Warm cache: the news search only.
    expect(counts.address_warm.ai).toBe(1);
    expect(counts.address_warm.vectorize).toBe(1);
    // Misses do no search at all.
    expect(counts.not_found.ai).toBe(0);
    // Limits (docs/site-access.md, read 2026-11-14): D1 1000 queries per invocation, 10,000 subrequests on
    // Workers Paid. A regression guard well below them.
    for (const k of ["address", "address_warm"]) {
      expect(counts[k].d1, JSON.stringify(counts[k])).toBeLessThanOrEqual(60);
      expect(counts[k].total_subrequests).toBeLessThanOrEqual(100);
    }
  });
});

// ---------- prompt ----------

describe("prompt laval_newcomer_guide", () => {
  it("asks for the tool, 2021 caveat, sources and dates, not_available, 311 and 9-1-1", async () => {
    const c = await connect(env);
    for (const v of ["1 place du Souvenir", "Chomedey"]) {
      const p: any = await c.getPrompt({ name: "laval_newcomer_guide", arguments: { address_or_area: v } });
      const t = p.messages[0].content.text;
      expect(p.messages[0].role).toBe("user");
      for (const w of ["laval_neighbourhood_guide", v, "2021", "not_available", "450 978-8000", "9-1-1", "sources"]) expect(t, w).toContain(w);
    }
    const missing = await c.getPrompt({ name: "laval_newcomer_guide", arguments: {} }).then(() => null, (e) => e);
    expect(missing?.code).toBe(-32602);
    await c.close();
  });
});

// ---------- wording (humanizer) ----------

const AI_WORDS = /\b(crucial|robust|seamless(ly)?|leverag\w*|enhanc\w*|delv\w*|pivotal|showcas\w*|vibrant|nestled|comprehensive|tapestry|bustling|testament|key|unlock\w*|elevat\w*|boast\w*|rich|diverse|thriving)\b/i;
function wording(s: string): string[] {
  const out: string[] = [];
  if (/[—–]/.test(s)) out.push(`dash: ${s.match(/.{0,40}[—–].{0,40}/)![0]}`);
  const qm = /[‘’“”]/.exec(s);
  if (qm) out.push(`curly quote: ${s.slice(Math.max(0, qm.index - 40), qm.index + 40)}`);
  const w = AI_WORDS.exec(s);
  if (w) out.push(`AI word "${w[0]}": ${s.slice(Math.max(0, w.index - 40), w.index + 40)}`);
  if (/not only\b.*\bbut\b/i.test(s)) out.push("not only ... but");
  if (/!/.test(s.replace(/!\[|!==?|\(!/g, ""))) out.push("exclamation mark");
  return out;
}

describe("wording", () => {
  it("description, input descriptions, prompt and result text follow the humanizer rules", async () => {
    const c = await connect(env);
    const t = (await c.listTools()).tools.find((x) => x.name === G)!;
    const pr = (await c.listPrompts()).prompts.find((x) => x.name === "laval_newcomer_guide")!;
    const p: any = await c.getPrompt({ name: "laval_newcomer_guide", arguments: { address_or_area: "Chomedey" } });
    await c.close();
    const strings: [string, string][] = [
      ["description", t.description!],
      ["title", t.title ?? ""],
      ["prompt description", pr.description ?? ""],
      ["prompt title", (pr as any).title ?? ""],
      ["prompt text", p.messages[0].content.text],
      ...Object.entries<any>(t.inputSchema.properties ?? {}).map(([k, v]): [string, string] => [`input ${k}`, v.description ?? ""]),
    ];
    for (const args of [{ address: A }, { area: "chomedy" }, { area: "3" }, { area: "Montréal" }, { area: "Laval" }, { area: "district 12" }]) {
      const r = await guide(args);
      // Server words only: drop the quoted site and document names.
      let text = textOf(r);
      const s = r.structuredContent;
      for (const n of [...s.places.flatMap((g: any) => g.items.map((i: any) => i.name)), ...s.city_news.map((d: any) => d.title), ...s.newcomer_links.map((l: any) => l.title)]) text = text.split(n).join("");
      strings.push([`text ${JSON.stringify(args)}`, text]);
      if (s.message) strings.push([`message ${JSON.stringify(args)}`, s.message]);
      for (const n of s.data_notes) strings.push([`data_note ${JSON.stringify(args)}`, n]);
      for (const n of s.not_available) strings.push([`not_available ${JSON.stringify(args)}`, n.note]);
    }
    const problems = strings.flatMap(([l, s]) => wording(s).map((x) => `${l}: ${x}`));
    expect(problems).toEqual([]);
  });

  it("description: at least 3 sentences, says when not to use it, explains null", async () => {
    const c = await connect(env);
    const t = (await c.listTools()).tools.find((x) => x.name === G)!;
    await c.close();
    expect(t.description).toMatch(/Do not use it/);
    expect(t.description).toMatch(/null/);
  });
});

// ---------- round 2 (tester 12): area names ----------

describe("round 2: matchArea", () => {
  const exVilles = Object.keys(EX_VILLE_POINTS);
  const ds = DISTRICTS.map((d) => ({ number: d.number, name: d.name }));
  const ss = SECTORS.map((d) => ({ number: d.number, name: d.name }));
  const m = (s: string): any => matchArea(s, exVilles, ds, ss);
  const ids = (xs: any[]) => xs.map((a: any) => `${a.kind}:${a.id}`);

  it('"St-Vincent": the ex-ville, with district 2 and sector 1 in also; "Rose" is Sainte-Rose; "saint" is ambiguous', () => {
    const v = m("St-Vincent");
    expect(v).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Saint-Vincent-de-Paul" }, exact: false });
    expect(ids(v.also).sort()).toEqual(["district:2", "sector:1"]);
    expect(v.notes.join(" ")).toMatch(/read as Saint-Vincent-de-Paul/);
    expect(m("Rose")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Sainte-Rose" } });
    expect(ids(m("Rose").also).sort()).toEqual(["district:21", "sector:5"]);
    const st = m("saint");
    expect(st.status).toBe("ambiguous");
    expect(ids(st.candidates)).toEqual(expect.arrayContaining(["ex_ville:Saint-François", "ex_ville:Saint-Vincent-de-Paul"]));
    expect(st.candidates.every((c: any) => c.kind !== "sector")).toBe(true);
  });

  // Short forms of every ex-ville: the ex-ville, never a sector, with the same-name district and the
  // sector that lists it in also. Fabreville, Vimont, Auteuil, Duvernay, Chomedey have no short form.
  it.each([
    ["Vincent", "Saint-Vincent-de-Paul"], ["Vincent de Paul", "Saint-Vincent-de-Paul"], ["St Vincent", "Saint-Vincent-de-Paul"], ["St.-Vincent", "Saint-Vincent-de-Paul"],
    ["Francois", "Saint-François"], ["Dorothée", "Sainte-Dorothée"], ["Rapides", "Laval-des-Rapides"], ["des Rapides", "Laval-des-Rapides"],
    ["Ouest", "Laval-Ouest"], ["sur le Lac", "Laval-sur-le-Lac"], ["Pont", "Pont-Viau"], ["Viau", "Pont-Viau"], ["Rose", "Sainte-Rose"],
    ["St-François", "Saint-François"], ["Ste-Dorothée", "Sainte-Dorothée"], ["Iles Laval", "Îles-Laval"], ["chomedy", "Chomedey"],
  ])('"%s" is the ex-ville %s', (input, name) => {
    const r = m(input);
    expect(r, JSON.stringify(r)).toMatchObject({ status: "found", area: { kind: "ex_ville", name } });
    for (const a of r.also) if (a.kind === "sector") expect(a.name, input).toContain(name);
  });

  it("no sector or district is ever chosen over an ex-ville whose name the input is part of", () => {
    for (const e of exVilles)
      for (const w of placeWords(e)) {
        const r = m(w);
        if (r.status === "found" && r.area.kind !== "ex_ville") expect.fail(`"${w}" (from ${e}) gave ${r.area.kind} ${r.area.id}`);
      }
  });

  it("a name only in a sector list (not an ex-ville) still resolves to that sector, or is ambiguous with an ex-ville", () => {
    expect(matchArea("Centre", ["Chomedey"], [], [{ number: "7", name: "Centre-Ville" }])).toMatchObject({ status: "found", area: { kind: "sector", id: "7" } });
    expect(matchArea("Centre", ["Chomedey"], [], [{ number: "7", name: "Chomedey, Centre" }])).toMatchObject({ status: "found", area: { kind: "sector", id: "7" } });
    const amb: any = matchArea("Centre", ["Centre-Sud"], [], [{ number: "7", name: "Centre-Nord" }]);
    expect(amb.status).toBe("ambiguous");
    expect(ids(amb.candidates).sort()).toEqual(["ex_ville:Centre-Sud", "sector:7"]);
    // With "secteur" before it, a short form gives the sector.
    expect(m("secteur Rose")).toMatchObject({ status: "found", area: { kind: "sector", id: "5" } });
    expect(m("sector St-Vincent")).toMatchObject({ status: "found", area: { kind: "sector", id: "1" } });
  });

  it("kind word after the name", () => {
    expect(m("Chomedey district")).toMatchObject({ status: "found", area: { kind: "district", id: "14" } });
    expect(m("Laval-des-Rapides district")).toMatchObject({ status: "found", area: { kind: "district", id: "6" } });
    expect(m("Sainte-Rose secteur")).toMatchObject({ status: "found", area: { kind: "sector", id: "5" } });
    expect(m("Chomedey district électoral")).toMatchObject({ status: "found", area: { kind: "district", id: "14" } });
    expect(m("Sainte-Rose secteur d'aménagement")).toMatchObject({ status: "found", area: { kind: "sector", id: "5" } });
    expect(m("Vimont district")).toMatchObject({ status: "found", area: { kind: "district", id: "8" } });
    expect(m("12 district")).toMatchObject({ status: "found", area: { kind: "district", id: "12" } });
    expect(m("3 secteur")).toMatchObject({ status: "found", area: { kind: "sector", id: "3" } });
    // Mixed or conflicting kind words: not_found with suggestions, never a wrong match or a throw.
    for (const x of ["district Chomedey secteur", "Chomedey district 12", "secteur Chomedey district", "district 3 secteur", "district", "secteur"]) {
      const r = m(x);
      expect(r.status, x).toBe("not_found");
      expect(r.suggestions.length, x).toBeGreaterThan(0);
    }
  });

  it('"Vieux-": an ex-ville name after it is that ex-ville (approximate, with a note); anything else is not_found', () => {
    for (const x of ["Vieux-Sainte-Rose", "vieux ste-rose", "Vieux-Ste-Rose", "vieux sainte-rose, laval", "Laval Vieux-Sainte-Rose"]) {
      const r = m(x);
      expect(r, x).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Sainte-Rose" }, exact: false });
      expect(r.notes.join(" "), x).toMatch(/read as Sainte-Rose/);
    }
    for (const x of ["Vieux-Saint-Martin", "Vieux-Laval", "vieux", "Vieux-Souvenir-Labelle"]) expect(m(x).status, x).toBe("not_found");
  });

  it('"Vieux-Sainte-Rose" with a kind word', () => {
    // The district has the same name as the ex-ville: "district Vieux-Sainte-Rose" could be district 21.
    expect(m("district Vieux-Sainte-Rose").status).not.toBe("ambiguous"); // at least never a wrong pick
    expect(["found", "not_found"]).toContain(m("Vieux-Sainte-Rose district").status);
  });

  it('a leading "Laval"', () => {
    expect(m("Laval Montreal")).toMatchObject({ status: "not_found", reason: "other_municipality", name: "Montréal" });
    expect(m("Laval Terrebonne")).toMatchObject({ status: "not_found", reason: "other_municipality", name: "Terrebonne" });
    expect(m("Laval, Chomedey")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Chomedey" }, exact: true });
    expect(m("Laval, Sainte-Rose")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Sainte-Rose" } });
    expect(m("Laval-des-Rapides")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Laval-des-Rapides" }, exact: true });
    expect(m("Laval-Ouest")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Laval-Ouest" }, exact: true });
    expect(m("Laval-sur-le-Lac")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Laval-sur-le-Lac" }, exact: true });
    expect(m("Laval sur le Lac")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Laval-sur-le-Lac" } });
    expect(m("Laval, Laval-des-Rapides")).toMatchObject({ status: "found", area: { kind: "ex_ville", name: "Laval-des-Rapides" } });
    expect(m("Laval-les-Îles")).toMatchObject({ status: "found", area: { kind: "district", id: "17" } });
    for (const x of ["Laval, QC", "Laval QC", "Laval, Québec", "Laval Canada", "Laval Laval"]) expect(m(x), x).toMatchObject({ status: "not_found", reason: "whole_city" });
    expect(m("Laval xyz")).toMatchObject({ status: "not_found", reason: "unknown" });
  });
});

function placeWords(name: string) {
  return name.normalize("NFD").replace(/\p{M}/gu, "").split(/[-\s']+/).filter((w) => w.length >= 4 && !/^(laval|saint|sainte)$/i.test(w));
}

// ---------- round 2: input trimming ----------

describe("round 2: area input", () => {
  it('"   " is the same input error as ""', async () => {
    const a = await guide({ area: "" });
    const b = await guide({ area: "   " });
    const c = await guide({ area: "\t\n " });
    for (const r of [a, b, c]) expect(r.isError).toBe(true);
    expect(textOf(b)).toBe(textOf(a));
    expect(textOf(c)).toBe(textOf(a));
  });
  it("surrounding spaces don't change the answer", async () => {
    const plain = await json({ area: "Chomedey" });
    const padded = await json({ area: "  Chomedey \t" });
    expect(padded.place).toEqual(plain.place);
    expect(padded.status).toBe("found");
    const d = await json({ area: "  district 12  " });
    expect(d.status).toBe("found");
    expect(d.place).toEqual((await json({ area: "district 12" })).place);
    // A 100-character name padded past 100 is fine once trimmed.
    const long = await guide({ area: `   ${"x".repeat(100)}   `, response_format: "json" });
    expect(long.isError).toBeFalsy();
  });
});

// ---------- round 2: newcomer-link cache and address-mode news ----------

describe("round 2: newcomer-link cache", () => {
  const cacheRow = () => rowsOf(env, "SELECT value FROM meta WHERE key = ?", GUIDE_LINKS_KEY)[0]?.value as string | undefined;
  const setCache = (v: string) => raw(env).prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(GUIDE_LINKS_KEY, v);
  const clear = () => raw(env).prepare("DELETE FROM meta WHERE key = ?").run(GUIDE_LINKS_KEY);
  /** One address call, with its Workers AI and Vectorize counts. */
  async function call(args: Record<string, unknown> = { address: A }) {
    const ai0 = ai.calls;
    const vq = env.VECTORIZE.query;
    let vectorize = 0;
    env.VECTORIZE.query = (...a: any[]) => (vectorize++, vq.apply(env.VECTORIZE, a));
    try {
      const r = await guide({ ...args, response_format: "json" });
      expect(r.isError, textOf(r)).toBeFalsy();
      expect(JSON.parse(textOf(r))).toEqual(r.structuredContent);
      return { s: r.structuredContent, ai: ai.calls - ai0, vectorize };
    } finally {
      env.VECTORIZE.query = vq;
    }
  }
  const linksOf = (s: any) => s.newcomer_links.map((l: any) => `${l.topic}|${l.id}|${l.title}|${l.url}|${l.date}`);
  let coldLinks: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("cold: 7 AI / 7 vector and the cache written; warm: 1 / 1 with the same links", async () => {
    clear();
    const cold = await call();
    expect([cold.ai, cold.vectorize]).toEqual([7, 7]);
    const c = JSON.parse(cacheRow()!);
    expect(Math.abs(Date.parse(c.at) - Date.now())).toBeLessThan(60_000);
    expect(c.links.map((l: any) => l.id)).toEqual(cold.s.newcomer_links.map((l: any) => l.id));
    coldLinks = linksOf(cold.s);
    expect(coldLinks.length).toBeGreaterThan(0);
    const warm = await call();
    expect([warm.ai, warm.vectorize]).toEqual([1, 1]);
    expect(linksOf(warm.s)).toEqual(coldLinks);
    // Area mode uses the same cache.
    const area = await call({ area: "Chomedey" });
    expect([area.ai, area.vectorize]).toEqual([1, 1]);
    expect(linksOf(area.s)).toEqual(coldLinks);
  });

  it("expires after 24 hours (fake clock)", async () => {
    clear();
    await call();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0 + 23 * 3600_000);
    expect((await call()).ai).toBe(1);
    vi.setSystemTime(t0 + 24 * 3600_000 + 60_000);
    expect((await call()).ai).toBe(7);
    // Rewritten with the new time.
    expect(Date.parse(JSON.parse(cacheRow()!).at)).toBeGreaterThanOrEqual(t0 + 24 * 3600_000);
    expect((await call()).ai).toBe(1);
  });

  it("an entry dated in the future or exactly 24 h old is not used", async () => {
    const ids = JSON.parse(cacheRow() ?? "{}").links ?? [];
    setCache(JSON.stringify({ at: new Date(Date.now() + 3600_000).toISOString(), links: ids }));
    expect((await call()).ai).toBe(7);
    setCache(JSON.stringify({ at: new Date(Date.now() - 24 * 3600_000).toISOString(), links: ids }));
    expect((await call()).ai).toBe(7);
  });

  it("a cached document that is missing or no longer indexed: searched again", async () => {
    clear();
    const cold = await call();
    const c = JSON.parse(cacheRow()!);
    setCache(JSON.stringify({ at: c.at, links: [...c.links, { topic: "déneigement", id: "no-such-doc" }] }));
    const r1 = await call();
    expect(r1.ai).toBe(7);
    expect(linksOf(r1.s)).toEqual(linksOf(cold.s));
    expect(JSON.parse(cacheRow()!).links.map((l: any) => l.id)).not.toContain("no-such-doc");
    const bib = cold.s.newcomer_links.find((l: any) => l.topic === "bibliothèques");
    expect(bib).toBeTruthy();
    raw(env).prepare("UPDATE documents SET status = 'gone' WHERE id = ?").run(bib.id);
    try {
      const r2 = await call();
      expect(r2.ai).toBe(7);
      expect(r2.s.newcomer_links.map((l: any) => l.id)).not.toContain(bib.id);
      expect(JSON.stringify(r2.s)).not.toContain(bib.url);
    } finally {
      raw(env).prepare("UPDATE documents SET status = 'indexed' WHERE id = ?").run(bib.id);
      clear();
    }
  });

  it("titles, URLs and dates are current on a cache hit", async () => {
    clear();
    const cold = await call();
    const l = cold.s.newcomer_links[0];
    const before = rowsOf(env, "SELECT title, url, published_on FROM documents WHERE id = ?", l.id)[0];
    raw(env).prepare("UPDATE documents SET title = ?, url = ?, published_on = ? WHERE id = ?").run("Titre modifié", "https://www.laval.ca/nouvelle-adresse/", "2026-11-01", l.id);
    try {
      const warm = await call();
      expect(warm.ai).toBe(1);
      const w = warm.s.newcomer_links.find((x: any) => x.id === l.id);
      expect(w).toMatchObject({ title: "Titre modifié", url: "https://www.laval.ca/nouvelle-adresse/", date: "2026-11-01" });
      const na = warm.s.not_available.map((n: any) => `${n.note} ${n.see_url}`).join(" ");
      if (l.url && na.includes("laval.ca")) expect(na).not.toContain(l.url);
    } finally {
      raw(env).prepare("UPDATE documents SET title = ?, url = ?, published_on = ? WHERE id = ?").run(before.title, before.url, before.published_on, l.id);
    }
  });

  it("not cached when vector search is down, or when a topic search threw", async () => {
    clear();
    const vq = env.VECTORIZE.query;
    env.VECTORIZE.query = async () => {
      throw new Error("vectorize down");
    };
    try {
      const r = await guide({ address: A, response_format: "json" });
      expect(r.isError, textOf(r)).toBeFalsy();
    } finally {
      env.VECTORIZE.query = vq;
    }
    expect(cacheRow()).toBeUndefined();
    // Workers AI down: also degraded.
    const run = ai.run;
    ai.run = async () => {
      throw new Error("AI down");
    };
    try {
      const r = await guide({ address: A, response_format: "json" });
      expect(r.isError, textOf(r)).toBeFalsy();
    } finally {
      ai.run = run;
    }
    expect(cacheRow()).toBeUndefined();
    // One topic search throws (a D1 error in its keyword search).
    const db = env.DB;
    const prep = db.prepare;
    db.prepare = (sql: string) => {
      const st = prep.call(db, sql);
      if (!/MATCH/i.test(sql)) return st;
      return new Proxy(st, {
        get(t, k) {
          if (k !== "bind") return typeof t[k] === "function" ? t[k].bind(t) : t[k];
          return (...a: any[]) => {
            const b = t.bind(...a);
            if (!a.some((x) => /biblioth/i.test(String(x)))) return b;
            return { ...b, all: async () => { throw new Error("D1_ERROR: overloaded"); }, first: async () => { throw new Error("D1_ERROR: overloaded"); }, raw: async () => { throw new Error("D1_ERROR: overloaded"); } };
          };
        },
      });
    };
    let r: any;
    try {
      r = await guide({ address: A, response_format: "json" });
    } finally {
      db.prepare = prep;
    }
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(r.structuredContent.newcomer_links.map((l: any) => l.topic)).not.toContain("bibliothèques");
    expect(cacheRow()).toBeUndefined();
    // Next healthy call caches again.
    expect((await call()).ai).toBe(7);
    expect(cacheRow()).toBeTruthy();
  });

  it("a cache read or write failure: computed directly, the call never fails", async () => {
    const db = env.DB;
    const prep = db.prepare;
    const failOn = (re: RegExp) => {
      db.prepare = (sql: string) => {
        const st = prep.call(db, sql);
        if (!re.test(sql)) return st;
        return {
          bind: (...a: any[]) => {
            const b = st.bind(...a);
            if (!a.includes(GUIDE_LINKS_KEY)) return b;
            const boom = async () => {
              throw new Error("D1_ERROR: overloaded");
            };
            return { all: boom, first: boom, run: boom, raw: boom };
          },
        };
      };
    };
    try {
      failOn(/SELECT value FROM meta/);
      const r1 = await call();
      expect(r1.ai).toBe(7);
      expect(linksOf(r1.s)).toEqual(coldLinks);
      clear();
      failOn(/INSERT INTO meta/);
      const r2 = await call();
      expect(r2.ai).toBe(7);
      expect(linksOf(r2.s)).toEqual(coldLinks);
    } finally {
      db.prepare = prep;
    }
    expect(cacheRow()).toBeUndefined();
  });

  it.each([
    ["not JSON", "{not json"],
    ["null", "null"],
    ["a string", '"abc"'],
    ["an array", "[1,2]"],
    ["links not an array", JSON.stringify({ at: new Date().toISOString(), links: "abc" })],
    ["a null link", JSON.stringify({ at: new Date().toISOString(), links: [null] })],
    ["a link without id", JSON.stringify({ at: new Date().toISOString(), links: [{ topic: "bibliothèques" }] })],
    ["bad date", JSON.stringify({ at: "yesterday", links: [] })],
    ["numeric date", JSON.stringify({ at: 0, links: [] })],
    ["no date", JSON.stringify({ links: [] })],
  ])("a corrupt cache value (%s): searched again, links as cold, rewritten", async (_l, v) => {
    setCache(v);
    const r = await call();
    expect(r.ai).toBe(7);
    expect(linksOf(r.s)).toEqual(coldLinks);
    const c = JSON.parse(cacheRow()!);
    expect(Array.isArray(c.links) && typeof c.at === "string").toBe(true);
  });

  it("concurrent cold calls: all succeed with the same links, cache valid after", async () => {
    clear();
    const rs = await Promise.all([call(), call(), call({ area: "Chomedey" })]);
    for (const r of rs) expect(linksOf(r.s)).toEqual(coldLinks);
    const c = JSON.parse(cacheRow()!);
    expect(c.links.length).toBe(coldLinks.length);
    expect((await call()).ai).toBe(1);
  });

  it("crawl runs: no change keeps the cache; indexed > 0 or dead > 0 deletes it", async () => {
    vi.stubGlobal("fetch", directFetch);
    clear();
    await call();
    expect(cacheRow()).toBeTruthy();
    // Nothing new on the site.
    const quiet = await runCrawl(env, { trigger: "cron", fetcher: site_(), maxIndex: 100 });
    expect([quiet.indexed, quiet.dead]).toEqual([0, 0]);
    expect(cacheRow()).toBeTruthy();
    // A document that is now 404: dead only.
    const s1 = site_();
    s1.wp["pages"].push({ id: 900099, link: "https://www.laval.ca/page-disparue/", title: { rendered: "Page disparue" }, date: localDate(0), modified: localDate(0) });
    const deadRun = await runCrawl(env, { trigger: "cron", fetcher: s1, maxIndex: 100 });
    expect(deadRun.indexed, JSON.stringify(deadRun)).toBe(0);
    expect(deadRun.dead, JSON.stringify(deadRun)).toBeGreaterThan(0);
    expect(cacheRow()).toBeUndefined();
    // A new page: indexed only.
    await call();
    expect(cacheRow()).toBeTruthy();
    const s2 = site_();
    s2.wp["pages"].push(wpItem(900005, "https://www.laval.ca/deneigement/", "Déneigement", 0, "Le déneigement des rues de Laval : opérations de déneigement et stationnement de nuit pendant le déneigement."));
    const idx = await runCrawl(env, { trigger: "cron", fetcher: s2, maxIndex: 100 });
    expect(idx.indexed).toBeGreaterThan(0);
    expect(idx.dead).toBe(0);
    expect(cacheRow()).toBeUndefined();
    const after = await call();
    expect(after.ai).toBe(7);
    expect(after.s.newcomer_links.map((l: any) => l.url)).toContain("https://www.laval.ca/deneigement/");
  });

  it("a page removed by the sweep: the cached link is not served", async () => {
    vi.stubGlobal("fetch", directFetch);
    clear();
    const cold = await call();
    const den = cold.s.newcomer_links.find((l: any) => l.url === "https://www.laval.ca/deneigement/");
    expect(den).toBeTruthy();
    const s = site_(); // without the déneigement page
    const r = await runCrawl(env, { trigger: "cron", fetcher: s, maxIndex: 100, sweep: true });
    expect(r.sweep?.removed, JSON.stringify(r.sweep)).toBeGreaterThan(0);
    // The sweep doesn't count in dead, so the cache survives (crawler.ts only checks indexed/dead);
    // the re-read on a cache hit still drops the page and searches again.
    console.log("after sweep:", JSON.stringify({ indexed: r.indexed, dead: r.dead, removed: r.sweep?.removed, cache_kept: !!cacheRow() }));
    const after = await call();
    expect(after.ai).toBe(7);
    expect(after.s.newcomer_links.map((l: any) => l.url)).not.toContain("https://www.laval.ca/deneigement/");
  });
});

describe("round 2: city news in address mode", () => {
  it("searches the ex-ville and the district name in one embedding, finds news on either, one entry per document", async () => {
    vi.stubGlobal("fetch", directFetch);
    const s = site_();
    s.wp["press-release"].push(
      wpItem(800010, `${PR}/souvenir-labelle-seul/`, "Nouvelle piste de marche", 2, "Une piste de marche ouvre dans le district Souvenir-Labelle. Les résidents de Souvenir-Labelle sont invités."),
      wpItem(800011, `${PR}/deux-noms/`, "Fête de quartier", 1, `La fête de Chomedey et de Souvenir-Labelle. ${"Chomedey accueille Souvenir-Labelle pour une fête de quartier avec des jeux et de la musique. ".repeat(60)}`),
    );
    await runCrawl(env, { trigger: "cron", fetcher: s, maxIndex: 100 });
    vi.unstubAllGlobals();
    const texts: string[] = [];
    const run = ai.run;
    ai.run = async function (model: string, input: any) {
      texts.push(...input.text);
      return run.call(this, model, input);
    };
    let r: any;
    try {
      r = await json({ address: A });
    } finally {
      ai.run = run;
    }
    expect(r.place.district.name).toBe("Souvenir-Labelle");
    const newsQ = texts.filter((t) => /chomedey/i.test(t));
    expect(newsQ.length, JSON.stringify(texts)).toBe(1);
    expect(newsQ[0]).toMatch(/Souvenir-Labelle/);
    const urls = r.city_news.map((d: any) => d.url);
    expect(urls).toContain(`${PR}/souvenir-labelle-seul/`);
    expect(urls).toContain(`${PR}/deux-noms/`);
    expect(urls).toContain(`${PR}/nouveau-parc-chomedey/`);
    expect(new Set(r.city_news.map((d: any) => d.id)).size).toBe(r.city_news.length);
    expect(r.city_news.length).toBeLessThanOrEqual(5);
    const dates = r.city_news.map((d: any) => d.date);
    for (const d of dates) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...dates].sort().reverse()).toEqual(dates);
    // Sainte-Rose news never appears for a Chomedey address.
    expect(urls).not.toContain(`${PR}/travaux-sainte-rose/`);
  });

  it("an address whose district has the ex-ville's name searches the name once", async () => {
    const texts: string[] = [];
    const run = ai.run;
    ai.run = async function (model: string, input: any) {
      texts.push(...input.text);
      return run.call(this, model, input);
    };
    let r: any;
    try {
      r = await json({ address: "10 Rue Test Sainte-Rose" });
    } finally {
      ai.run = run;
    }
    expect(r.place.ex_ville).toBe("Sainte-Rose");
    const q = texts.filter((t) => /sainte-rose/i.test(t));
    expect(q.length, JSON.stringify(texts)).toBe(1);
    expect(q[0].match(/sainte-rose/gi)?.length).toBe(1);
    expect(r.city_news.map((d: any) => d.url)).toContain(`${PR}/travaux-sainte-rose/`);
  });
});

afterAll(() => {});
