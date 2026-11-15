// Everything specific to laval.ca lives here.

export const SITE_ORIGIN = "https://www.laval.ca";
export const CITY_NAME = "Laval";
export const TOOL_PREFIX = "laval";
// Source: https://www.laval.ca/organisation-municipale/311-services-en-ligne/nous-joindre/ (fetched 2026-11-14):
// "Appelez-nous au 311 ou au 450 978-8000 si vous êtes à l'extérieur de Laval"
export const CITY_PHONE = "311 (450 978-8000 de l'extérieur de Laval / from outside Laval)";
export const CITY_CONTACT_URL = "https://www.laval.ca/organisation-municipale/311-services-en-ligne/nous-joindre/";

export type Kind =
  | "news_release"
  | "public_notice"
  | "by_law"
  | "council_document"
  | "page"
  | "attachment";

export const KINDS: readonly Kind[] = [
  "news_release",
  "public_notice",
  "by_law",
  "council_document",
  "page",
  "attachment",
];

export const KIND_LABELS: Record<Kind, { fr: string; en: string }> = {
  news_release: { fr: "Communiqué de presse", en: "Press release" },
  public_notice: { fr: "Avis public", en: "Public notice" },
  by_law: { fr: "Règlement", en: "By-law" },
  council_document: { fr: "Document du greffe", en: "Council / committee document" },
  page: { fr: "Page", en: "Page" },
  attachment: { fr: "Pièce jointe", en: "Attachment" },
};

/** WordPress REST post types we index, in indexing priority order. */
export interface WpSource {
  type: string; // REST base, e.g. "press-release"
  kind: Kind;
  /** true: body is in content.rendered; false: `link` serves a PDF. */
  htmlBody: boolean;
}

export const WP_SOURCES: readonly WpSource[] = [
  { type: "press-release", kind: "news_release", htmlBody: true },
  { type: "regulation", kind: "by_law", htmlBody: true },
  { type: "registry-document", kind: "council_document", htmlBody: false },
  { type: "pages", kind: "page", htmlBody: true },
];

/**
 * Never index these. /wp-admin/ is disallowed in laval.ca's robots.txt; /author/ pages
 * appear as `author_link` in the REST API (test/fixtures/wp-regulation.json). Other
 * post types (e.g. missing persons) are excluded simply by not being in WP_SOURCES.
 */
export const EXCLUDED_PATH_PREFIXES = ["/wp-admin/", "/author/"];

export const NOTICES_LISTING = `${SITE_ORIGIN}/organisation-municipale/avis-publics-memoires/avis-publics/`;
export const noticesPageUrl = (page: number) =>
  page <= 1 ? NOTICES_LISTING : `${NOTICES_LISTING}?findstr%5Bgroup%5D=public-notices&findstr%5Bpage%5D=${page}`;

export const KIND_PRIORITY: Kind[] = [
  "news_release",
  "public_notice",
  "by_law",
  "council_document",
  "page",
  "attachment",
];

// Tunables (overridable via env vars, see wrangler.jsonc)
export const DEFAULTS = {
  maxRequestsPerRun: 300,
  /** Bright Data requests per UTC day for the hourly backlog runs (≈ $0.75 at $1.50/1K). */
  dailyRequestBudget: 500,
  maxIndexPerRun: 60,
  sweepDays: 7,
  minDelayMs: 4000, // direct mode only
  fetchTimeoutMs: 60_000,
  maxBytes: 25 * 1024 * 1024,
  maxChunksPerDoc: 400,
  /** D1 rows are capped at 2,000,000 bytes (developers.cloudflare.com/d1/platform/limits/). */
  maxTextBytes: 1_500_000,
  maxJsonParamBytes: 900_000,
  chunkChars: 1400,
  /**
   * Documents too long to index whole (> maxChunksPerDoc chunks or > maxTextBytes) are
   * split into sections of at most this many characters (splitSections in src/text.ts).
   */
  sectionChars: 300_000,
  /** Sections shorter than this are merged into the next one. */
  minSectionChars: 2_000,
  /**
   * unpdf (the fallback when toMarkdown fails) runs inside the Worker: on the 24.6 MB
   * Code de l'urbanisme it peaked near 240 MB (heap + buffers, Node 22, 2026-11-15),
   * well over a Worker's 128 MB. Larger PDFs fail cleanly instead of crashing the run.
   */
  unpdfMaxBytes: 8 * 1024 * 1024,
  maxAttempts: 3,
  /** Pause after a bot check or block; the hourly backlog run retries after it. */
  backoffMs: 20 * 60 * 1000,
  lockMs: 20 * 60 * 1000,
  /**
   * Stop starting new documents after 10 min: a Cron Trigger may run 15 min of wall time
   * (developers.cloudflare.com/workers/platform/limits/), and the first hourly run took
   * 14 min 45 s (2026-11-15). Being cut off would skip cleanup and leave the lock held.
   */
  runTimeMs: 10 * 60 * 1000,
  wpPerPage: 100,
  /** Overlap applied to the modified_after cursor so nothing slips between runs. */
  cursorOverlapMs: 60 * 60 * 1000,
};

// ---------- Open data (Données Québec) for the address tools ----------

/** The only host the open-data importer may contact (never laval.ca, never Bright Data). */
export const OPENDATA_HOST = "www.donneesquebec.ca";
export const OPENDATA_ORIGIN = `https://${OPENDATA_HOST}`;
export const packageShowUrl = (name: string) => `${OPENDATA_ORIGIN}/recherche/api/3/action/package_show?id=${encodeURIComponent(name)}`;
export const datasetPageUrl = (name: string) => `${OPENDATA_ORIGIN}/recherche/dataset/${encodeURIComponent(name)}`;
/** 08:00 UTC daily: the importer only (must match wrangler.jsonc). */
export const OPENDATA_CRON = "0 8 * * *";
export const OPENDATA_LICENCE = "CC-BY 4.0";

/**
 * Meta key caching the neighbourhood guide's newcomer links (one search per topic). Valid for
 * GUIDE_LINKS_TTL_MS, and deleted by any crawl run that indexed or removed a document.
 */
export const GUIDE_LINKS_KEY = "guide_links";
export const GUIDE_LINKS_TTL_MS = 24 * 60 * 60 * 1000;

export type DatasetId = "addresses" | "districts" | "zoning" | "sectors" | "roadwork" | "sites" | "bike_paths" | "permits";

/**
 * CKAN package names, verified 2026-11-15 with package_show. Import order matters: addresses
 * first (permits and leisure sites are geocoded against them), sectors before sites (the planning
 * sector picks between ex-villes), and the two small datasets before the 40 MB permits file so a
 * run that hits the time limit still loads them.
 */
export const DATASETS: Record<DatasetId, { pkg: string }> = {
  addresses: { pkg: "geolocalisation-des-adresses" },
  districts: { pkg: "limites-des-districts-electoraux-des-dernieres-elections-municipales" },
  zoning: { pkg: "cdu-type-milieux" },
  sectors: { pkg: "limites-des-secteurs-d-amenagement" },
  roadwork: { pkg: "chantiers-routiers" },
  // Resource last modified 2021-01-21: the tools say this list is from 2021 and may be out of date.
  sites: { pkg: "sites-de-loisirs" },
  // Resource last modified 2026-04-10. Lines in MTM zone 8, like roadwork.
  bike_paths: { pkg: "pistes-cyclables-et-pietonnieres" },
  permits: { pkg: "permis-de-construction" },
};
export const DATASET_IDS = Object.keys(DATASETS) as DatasetId[];

export const OPENDATA = {
  /** Largest CSV we accept (permis-de-construction was 40.8 MB on 2026-11-15). */
  maxBytes: 120 * 1024 * 1024,
  apiTimeoutMs: 30_000,
  downloadTimeoutMs: 5 * 60_000,
  maxRedirects: 3,
  /** Rows per JSON parameter stay small; one batch stays under DEFAULTS.maxJsonParamBytes. */
  maxStmtBytes: 200_000,
  maxStmtsPerBatch: 100,
  deleteChunk: 10_000,
  lockMs: 20 * 60 * 1000,
  /** Don't start another dataset after this (a cron may run 15 min of wall time). */
  runTimeMs: 11 * 60 * 1000,
  permitsSince: "2016-01-01",
  roadworkKeepDays: 7,
  /**
   * A leisure site whose civic number isn't in the address list is placed at the nearest number
   * on the same street, but only when that number is at most this far off (on 2026-11-15 the
   * sites that matched this way were 1 to 27 numbers off).
   */
  siteMaxCivicGap: 100,
};

export const userAgent = (projectUrl?: string) =>
  `laval-mcp/0.1 (unofficial civic information service; +${projectUrl || "contact pending"})`;
