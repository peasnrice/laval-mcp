// Small Données Québec fixtures (real column headers from the plan) and a fake www.donneesquebec.ca.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CH: [number, number] = [285689.645, 5045755.938]; // City Hall, 1 place du Souvenir (MTM 8)
const [X, Y] = CH;
const pt = (x: number, y: number) => `POINT  ( ${x.toFixed(8)} ${y.toFixed(8)})`;
const sq = (cx: number, cy: number, r: number) => `(${cx - r} ${cy - r}, ${cx + r} ${cy - r}, ${cx + r} ${cy + r}, ${cx - r} ${cy + r}, ${cx - r} ${cy - r})`;
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const csv = (header: string, rows: string[][], eol = "\r\n", bom = true) => (bom ? "﻿" : "") + [header, ...rows.map((r) => r.join(","))].join(eol) + eol;

export const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "opendata");
export const fixtureCsv = (name: string) => readFileSync(join(FIXTURE_DIR, name), "utf8");

// ---------- addresses ----------
export const SR: [number, number] = [282000, 5053000]; // Sainte-Rose
export const SD: [number, number] = [281000, 5042000]; // Sainte-Dorothée
export const ADDRESS_HEADER = "NO_CIVIQUE,RUE,EX_VILLE,CIVIQUE,ALPHA,GENERIQUE,LIEN,TOPONYME,NOM_ADRESSE,WKT";
export const addressRows = (): string[][] => {
  const a = (civic: string, rue: string, ev: string, x: number, y: number, alpha = "") => [
    `${civic}${alpha}`,
    q(rue),
    q(ev),
    civic,
    alpha,
    rue.split(" ")[0],
    "",
    q(rue),
    q(`${rue.toLowerCase()}, ${ev}`), // quoted comma
    pt(x, y),
  ];
  return [
    a("1", "Place du Souvenir", "Chomedey", X, Y),
    a("3", "Place du Souvenir", "Chomedey", X + 30, Y),
    a("100", "Boulevard Chomedey", "Chomedey", X + 150, Y),
    a("400", "Rue Far", "Chomedey", X + 600, Y),
    a("209", "Boulevard Curé-Labelle", "Sainte-Rose", SR[0], SR[1]),
    a("209", "Boulevard Curé-Labelle", "Sainte-Rose", SR[0] + 5, SR[1], "A"),
    a("100", "Rue Principale", "Sainte-Rose", SR[0] + 500, SR[1] + 500),
    a("100", "Rue Principale", "Sainte-Dorothée", SD[0] + 100, SD[1] + 100),
    a("18", "Rue Bonaparte", "Sainte-Rose", SR[0] + 800, SR[1]),
    a("20", "Rue Bonaparte", "Sainte-Rose", SR[0] + 810, SR[1]),
    a("24", "Rue Bonaparte", "Sainte-Rose", SR[0] + 830, SR[1]),
    a("393", "Chemin du Bord-de-l'Eau", "Sainte-Dorothée", SD[0] + 200, SD[1]),
    a("1500", "Montée Saint-François", "Saint-François", 296000, 5055000),
    a("250", "Avenue des Bois", "Chomedey", X - 300, Y + 300),
    a("1306", "Rue Patrick", "Fabreville", 279000, 5050000),
    a("55", "Rue Sainte-Rose", "Sainte-Rose", SR[0] + 300, SR[1] + 300),
  ];
};

// ---------- districts (hole + multipolygon) ----------
export const DISTRICT_HEADER = "NOM,NUMERO,CONSEILLER,TEL_CELL,COURRIEL,WKT";
export const districtRows = (): string[][] => [
  // Square around City Hall, with a hole around 400 Rue Far.
  ["Souvenir-Test", "10", "Jeanne Exemple", "450 978-0000 #1010", "j.exemple@laval.ca", q(`POLYGON  (${sq(X, Y, 1000)}, ${sq(X + 600, Y, 50)})`)],
  // The hole, plus Sainte-Rose: a multipolygon; the WKT spans two lines inside the quotes.
  ["Îlot-Rose", "11", "Paul Témoin", "450 978-1111", "p.temoin@laval.ca", q(`MULTIPOLYGON  ((${sq(X + 600, Y, 50)}),\r\n ((${SR[0] - 1500} ${SR[1] - 1500}, ${SR[0] + 1500} ${SR[1] - 1500}, ${SR[0] + 1500} ${SR[1] + 1500}, ${SR[0] - 1500} ${SR[1] + 1500}, ${SR[0] - 1500} ${SR[1] - 1500})))`)],
  ["Dorothée-Test", "12", "Marie Modèle", "", "m.modele@laval.ca", q(`POLYGON  (${sq(SD[0], SD[1], 1500)})`)],
];

// ---------- zoning ----------
export const ZONING_HEADER = "TYPE_MILIE,NO_ZONE,TM_ZONE,PI_CV,PI_TER_PAT,NM_TER_PAT,PI_GR_ARTE,PI_ENS_BAT,NM_ENS_BAT,PI_AGR_URB,PI_SECT_MV,WKT";
export const zoningRows = (): string[][] => [
  ["T5.2", "5807", "T5.2-5807", "Oui", "Oui", q("Vieux-Souvenir"), "Non", "Non-applicable", "", "Non", "Non", q(`POLYGON  (${sq(X, Y, 200)})`)],
  ["T4.1", "4101", "T4.1-4101", "Non", "Non", q("Hors territoire patrimonial"), "Non", "Non-applicable", "", "Non", "Non", q(`POLYGON  (${sq(SR[0], SR[1], 2000)})`)],
];

// ---------- sectors ----------
export const SECTOR_HEADER = "SECTEUR,NO_SECTEUR,WKT";
export const sectorRows = (): string[][] => [
  [q("Chomedey"), "3", q(`POLYGON  (${sq(X, Y, 3000)})`)],
  [q("Vimont, Auteuil"), "6", q(`POLYGON  (${sq(SR[0], SR[1], 3000)})`)],
];

// ---------- roadwork (dates relative to now) ----------
export const ROADWORK_HEADER = "TYPE,STATUT,DATE_DEBUT,DATE_FIN,REMARQUE,NATURE_TRAVAUX,ALERTE511,CIRCULATION,PUBLIQUE,ENTRAVE,RESPONSABLE,LOCALISATION,WKT";
export const usDate = (days: number, now = new Date()) => {
  const d = new Date(now.getTime() + days * 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} 00:00:00`;
};
export const roadworkRows = (now = new Date()): string[][] => {
  const r = (loc: string, statut: string, start: number, end: number, wkt: string, type = "Entrave") => [
    type,
    statut,
    usDate(start, now),
    usDate(end, now),
    q(`Remarque, ${loc}`),
    q("Entretien réseau"),
    "Non",
    "Normale",
    "Oui",
    "Partielle",
    q("Ville de Laval"),
    q(loc),
    q(wkt),
  ];
  return [
    r("R1 current 50m", "Existant", -10, 10, `LINESTRING  ( ${X - 100} ${Y + 50}, ${X + 100} ${Y + 50})`),
    r("R2 current 400m", "Existant", -2, 30, pt(X, Y + 400)),
    r("R3 far 1000m", "Existant", -2, 30, pt(X, Y + 1000)),
    r("R4 abandoned", "Abandonné", -2, 30, pt(X + 10, Y)),
    r("R5 ended 30 days ago", "Existant", -60, -30, pt(X + 10, Y)),
    r("R6 ended 3 days ago", "Existant", -20, -3, pt(X + 10, Y)),
    r("R7 planned 100m", "Planifié", 5, 20, pt(X + 100, Y), "Fermeture"),
    // Multi-line quoted WKT, a MULTILINESTRING.
    r("R8 multiline 200m", "Existant", -1, 5, `MULTILINESTRING  (( ${X - 50} ${Y - 200}, ${X + 50} ${Y - 200}),\n ( ${X + 5000} ${Y}, ${X + 5100} ${Y}))`),
    r("R9 old 2017", "Existant", -3300, -3290, pt(X, Y)),
    r("R10 abandonne (no accent)", "ABANDONNE", -2, 30, pt(X + 10, Y)),
  ];
};

// ---------- permits ----------
export const PERMIT_HEADER = `"NO_PERMIS","TYPE_PERMIS","TYPE_PERMIS_DESCR","CATEGORIE_BATIMENT","TYPE_BATIMENT",DATE_EMISSION,"STRUCTURE",COUT_PERMIS,NOMBRE_ETAGES,NOMBRE_LOGEMENTS,SUP_CA,"LOTS","ENTREPRENEUR","ADRESSE","EXVILLE_CODE","EXVILLE_DESCR",OCCUPATION_DEBUT,OCCUPATION_FIN,"ADRESSE_DETAILS"`;
export const isoDaysAgo = (days: number, now = new Date()) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
export const permitRows = (now = new Date(), extra = 0): string[][] => {
  const p = (no: string, date: string, adresse: string, code: string, ev: string, units = "1", cost = "557.00") => [
    q(no), q("PN"), q("Permis de construction - nouvelle"), q("Bâtiment - H"), q("Habitation"), date, q("isolée"), cost, "2", units, "114.17",
    q(" 1 594 771"), q("CONSTRUCTION EXEMPLE INC."), q(adresse), q(code), q(ev), "", "", q(""),
  ];
  const rows = [
    p("PN-P1", isoDaysAgo(100, now), "1 Place du Souvenir (CH)", "CH", "Chomedey"),
    p("PN-P2", isoDaysAgo(300, now), "3 Place du Souvenir (CH)", "CH", "Chomedey"),
    p("PN-P3", isoDaysAgo(3 * 365 + 10, now), "100 Boulevard Chomedey (CH)", "CH", "Chomedey"),
    p("PN-P4", "2015-06-01", "1 Place du Souvenir (CH)", "CH", "Chomedey"),
    p("PN-P5", isoDaysAgo(50, now), "400 Rue Far (CH)", "CH", "Chomedey"),
    p("PN-P6", "2020-01-01", "209A Boulevard Curé-Labelle (RO)", "RO", "Sainte-Rose"),
    p("PN-P7", isoDaysAgo(20, now), "1306 Rue Patrick (DO)", "DO", "Sainte-Dorothée"),
    p("PN-P8", isoDaysAgo(20, now), "9999 Rue Inconnue (CH)", "CH", "Chomedey"),
    p("PN-P9", "2016-01-01", "1 Place du Souvenir (CH)", "CH", "Chomedey"),
    p("PN-P10", "2015-12-31", "1 Place du Souvenir (CH)", "CH", "Chomedey"),
  ];
  for (let i = 0; i < extra; i++) rows.push(p(`PN-X${i}`, isoDaysAgo(10 + i, now), "3 Place du Souvenir (CH)", "CH", "Chomedey"));
  return rows;
};

// ---------- the fake site ----------
export const PKG = {
  addresses: "geolocalisation-des-adresses",
  districts: "limites-des-districts-electoraux-des-dernieres-elections-municipales",
  zoning: "cdu-type-milieux",
  sectors: "limites-des-secteurs-d-amenagement",
  roadwork: "chantiers-routiers",
  sites: "sites-de-loisirs",
  bike_paths: "pistes-cyclables-et-pietonnieres",
  permits: "permis-de-construction",
} as const;
export type Ds = keyof typeof PKG;

export interface DqDataset {
  title: string;
  modified: string;
  csv: string;
  /** Override the resource URL (e.g. on another host). */
  url?: string;
  /** Status of package_show. */
  apiStatus?: number;
  /** Status / redirect of the CSV download. */
  download?: (url: string) => Response | Promise<Response> | null;
}

export function defaultDatasets(now = new Date(), opts: { permitsExtra?: number } = {}): Record<Ds, DqDataset> {
  return {
    addresses: { title: "Géolocalisation des adresses", modified: "2025-08-19T20:10:58.675356", csv: csv(ADDRESS_HEADER, addressRows()) },
    districts: { title: "Limites des districts électoraux", modified: "2026-05-01T10:00:00", csv: csv(DISTRICT_HEADER, districtRows()) },
    zoning: { title: "CDU - Types de milieux", modified: "2026-10-02T10:00:00", csv: csv(ZONING_HEADER, zoningRows(), "\n") },
    sectors: { title: "Limites des secteurs d'aménagement", modified: "2025-04-01T14:22:41", csv: csv(SECTOR_HEADER, sectorRows(), "\r\n", false) },
    roadwork: { title: "Chantiers routiers", modified: isoDaysAgo(0, now) + "T05:00:00", csv: csv(ROADWORK_HEADER, roadworkRows(now)) },
    sites: { title: "Sites de loisirs", modified: "2021-01-21T15:07:37.502713", csv: fixtureCsv("sites-real-sample.csv") },
    bike_paths: { title: "Pistes cyclables et piétonnières", modified: "2026-04-10T13:20:05.000000", csv: fixtureCsv("bike-paths-real-sample.csv") },
    permits: { title: "Permis de construction", modified: "2026-03-31T21:06:11.361329", csv: csv(PERMIT_HEADER, permitRows(now, opts.permitsExtra ?? 0)) },
  };
}

export const csvUrl = (pkg: string) => `https://www.donneesquebec.ca/recherche/dataset/${pkg}/resource/abc/download/${pkg}.csv`;

/** Streams a string in chunks of `size` bytes (cuts inside UTF-8 sequences, CRLF and quotes). */
export function byteStream(s: string, size: number, opts: { pauseAfter?: number; pause?: Promise<void>; failAfter?: number } = {}): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(s);
  let off = 0;
  let n = 0;
  return new ReadableStream({
    async pull(ctrl) {
      if (opts.failAfter !== undefined && n >= opts.failAfter) {
        ctrl.error(new TypeError("network reset"));
        return;
      }
      if (opts.pauseAfter !== undefined && n === opts.pauseAfter && opts.pause) await opts.pause;
      if (off >= bytes.length) return ctrl.close();
      ctrl.enqueue(bytes.slice(off, off + size));
      off += size;
      n++;
    },
  });
}

export class FakeDQ {
  calls: string[] = [];
  chunk = 4096;
  /** Per-dataset stream options for the download. */
  streamOpts: Partial<Record<Ds, Parameters<typeof byteStream>[2]>> = {};
  constructor(public ds: Record<Ds, DqDataset> = defaultDatasets()) {}
  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    this.calls.push(url);
    const u = new URL(url);
    if (u.hostname !== "www.donneesquebec.ca") throw new Error(`FakeDQ: request to another host: ${u.hostname}`);
    if (init?.redirect !== "manual") throw new Error("FakeDQ: redirects must be manual");
    if (u.pathname === "/recherche/api/3/action/package_show") {
      const id = u.searchParams.get("id");
      const key = (Object.keys(PKG) as Ds[]).find((k) => PKG[k] === id);
      if (!key) return new Response(JSON.stringify({ success: false }), { status: 404 });
      const d = this.ds[key];
      if (d.apiStatus && d.apiStatus !== 200) return new Response("err", { status: d.apiStatus });
      return Response.json({
        success: true,
        result: {
          name: id,
          title: d.title,
          metadata_modified: d.modified,
          resources: [
            { format: "GeoJSON", url: (d.url ?? csvUrl(id!)).replace(/\.csv$/, ".geojson"), last_modified: d.modified },
            { format: "CSV", url: d.url ?? csvUrl(id!), last_modified: d.modified, metadata_modified: "2026-12-31T00:00:00" },
          ],
        },
      });
    }
    const key = (Object.keys(PKG) as Ds[]).find((k) => u.pathname.endsWith(`/${PKG[k]}.csv`) || (this.ds[k].url && url === this.ds[k].url));
    if (!key) return new Response("not found", { status: 404 });
    const custom = await this.ds[key].download?.(url);
    if (custom) return custom;
    return new Response(byteStream(this.ds[key].csv, this.chunk, this.streamOpts[key]), { status: 200, headers: { "Content-Type": "text/csv" } });
  };
}
