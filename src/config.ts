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

export const userAgent = (projectUrl?: string) =>
  `laval-mcp/0.1 (unofficial civic information service; +${projectUrl || "contact pending"})`;
