import { McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate, completable } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addressLabel, placeKey, resolveAddress, type Resolved } from "./address";
import { CITY_CONTACT_URL, CITY_NAME, CITY_PHONE, DATASETS, GUIDE_LINKS_KEY, GUIDE_LINKS_TTL_MS, KINDS, KIND_LABELS, OPENDATA, OPENDATA_LICENCE, SITE_ORIGIN, TOOL_PREFIX, datasetPageUrl, type DatasetId, type Kind } from "./config";
import { logErrorName, type Env } from "./env";
import { distanceToGeometry, lengthWithinRadius, parseWkt, pointInGeometry, type Geometry, type Pt } from "./geo";
import { OdStore, type AddressRow, type BikePathRow, type DatasetState, type PolygonHit, type SiteFacility, type SiteRow } from "./odstore";
import {
  CATEGORY_IDS,
  CATEGORY_LABELS,
  areaInput,
  areaLabel,
  bookable as bookingNeeded,
  facilityLabels,
  matchArea,
  mentions,
  sectorExVilles,
  siteAddressLabel,
  siteCategories,
  type AreaOption,
  type CategoryId,
} from "./neighbourhood";
import { hybridSearch } from "./search";
import { Store, type DocRow } from "./store";
import { cutAtParagraph, snippet } from "./text";

export const CHARACTER_LIMIT = 25_000;

export const INSTRUCTIONS = `Unofficial assistant for information published by the City of ${CITY_NAME} (Québec) on ${SITE_ORIGIN}. Not affiliated with the City.
- Reply in the user's language. The source documents are mostly in French, so translate as needed.
- Cite every factual claim with the official URL returned by the tools. Never invent or guess URLs.
- The documents are mostly in French: search with French keywords (translate the user's question), for example "collecte des feuilles" rather than "leaf collection".
- Use ${TOOL_PREFIX}_search_documents for questions, ${TOOL_PREFIX}_list_updates for "what's new / recent notices", and ${TOOL_PREFIX}_get_document to read a document before stating dates, amounts, deadlines or schedules.
- Each document can also be read as the resource laval://document/{id} (same id as in tool results).
- Always say how recent a document is (its date). Older documents may be out of date.
- For a street address in ${CITY_NAME} (its district and councillor, zoning, nearby roadwork or building permits), use ${TOOL_PREFIX}_resolve_address, ${TOOL_PREFIX}_get_councillor, ${TOOL_PREFIX}_get_zoning, ${TOOL_PREFIX}_get_roadwork or ${TOOL_PREFIX}_list_permits_near. They use the City's open data on Données Québec (CC-BY 4.0): give the source line and data date they return, and if several addresses match, ask which one.
- For a guide to a neighbourhood (an address, an ex-ville such as Chomedey, a district or a planning sector) for newcomers or residents, use ${TOOL_PREFIX}_neighbourhood_guide. Its leisure-site list is from 2021: say it may be out of date.
- Every tool returns structured content with the same fields each time. A null field means the value is unknown or does not apply. A lookup that finds nothing is a normal result with status "not_found" and a message on what to try next, not an error.
- This is not legal advice. For anything official or binding, tell people to check with the City: ${CITY_PHONE}, ${CITY_CONTACT_URL}. Emergencies: 9-1-1.`;

const kindEnum = z.enum(KINDS as [Kind, ...Kind[]]);
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const format = z
  .enum(["markdown", "json"])
  .default("markdown")
  .describe('"markdown" (default) gives compact text. "json" makes the text block the same JSON as the structured content.');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// ---------- output vocabulary (shared by every tool) ----------

const ISO_DT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** True when the calendar date and clock time exist as written (Date.UTC would roll 02-30 or 25:00 over). */
function validParts(y: number, mo: number, d: number, h = 0, mi = 0, sec = 0): boolean {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || sec > 59) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** A site-local (Laval) wall-clock time as a UTC instant. */
function lavalLocalToUtc(m: RegExpExecArray): string | null {
  if (!validParts(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0))) return null;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  const offset = (t: number) => Date.parse(`${new Date(t).toLocaleString("sv-SE", { timeZone: "America/Toronto", hour12: false }).replace(" ", "T")}Z`) - t;
  let t = asUtc - offset(asUtc);
  t = asUtc - offset(t);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Any timestamp we store, as an ISO 8601 UTC timestamp, or null when it isn't one (e.g. a content hash). */
export function isoTimestamp(s: string | null | undefined): string | null {
  if (!s) return null;
  const v = s.trim();
  const iso = ISO_DT.exec(v);
  if (iso) {
    if (!validParts(+iso[1], +iso[2], +iso[3], +iso[4], +iso[5], +(iso[6] ?? 0))) return null;
    if (iso[8] !== undefined && (+iso[8] > 23 || +iso[9] > 59)) return null;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  const local = LOCAL_DT.exec(v);
  if (local) return lavalLocalToUtc(local);
  const day = DATE_ONLY.exec(v);
  if (day && validParts(+day[1], +day[2], +day[3])) return `${v}T00:00:00.000Z`;
  return null;
}

const DATE_PRECISIONS = ["day", "month", "year"] as const;
type DatePrecision = (typeof DATE_PRECISIONS)[number];

const Str = (d: string) => z.string().nullable().describe(d);
const Num = (d: string) => z.number().nullable().describe(d);

const SourceSchema = z
  .object({
    dataset: Str("Données Québec dataset title; null for the laval.ca document index"),
    site: Str("Website the documents were indexed from; null for open data"),
    url: z.string().describe("Page to cite for the source"),
    version_date: Str("Date of the data version answered from (YYYY-MM-DD); null when unknown"),
    retrieved_at: Str("When this service last loaded the data (ISO timestamp); null when never"),
    licence: Str("Licence of the data; null when not stated"),
    publisher: z.string().describe("Who publishes the data"),
  })
  .describe("Where the answer comes from");

const DocSchema = z.object({
  id: z.string().describe("Document id, for laval_get_document and laval://document/{id}"),
  title: z.string(),
  url: z.string().describe("Official laval.ca URL to cite"),
  kind: kindEnum,
  kind_label: z.string().describe("Document type in plain English"),
  date: Str("Publication date (YYYY-MM-DD); null when unknown. See date_precision"),
  date_precision: z.enum(DATE_PRECISIONS).nullable().describe('"day", "month" or "year": how much of date is known; null when date is null'),
  updated_at: Str("When laval.ca last changed the page (ISO timestamp); null when unknown"),
  indexed_at: Str("When this service last indexed the text (ISO timestamp); null when not indexed yet"),
  parent_id: Str("For a section of a long document, the id of the whole document; otherwise null"),
  summary: Str("Short summary from laval.ca; null when none"),
  other_language_url: Str("Same page in the other language; null when none"),
  category: Str("laval.ca category; null when none"),
  language: z.string().describe('"fr" or "en"'),
});
type DocOut = z.infer<typeof DocSchema>;

const Paging = {
  total: z.number().int().describe("Total number of matching items"),
  offset: z.number().int().describe("Offset of the first item returned"),
  next_offset: z.number().int().nullable().describe("Offset for the next page; null when there is no more"),
  has_more: z.boolean().describe("True when next_offset is not null"),
};

const Message = Str("What was found or what to try next; null when there is nothing to add");

const AddressSchema = z.object({
  label: z.string().describe("The address as written in the City's list"),
  civic: z.number().int(),
  letter: Str("Civic letter (e.g. A); null when none"),
  street: z.string(),
  ex_ville: z.string().describe("Former town (neighbourhood) of the address"),
  x: z.number().describe("MTM zone 8 easting (EPSG:32188), metres"),
  y: z.number().describe("MTM zone 8 northing (EPSG:32188), metres"),
});
const MatchEnum = z
  .enum(["exact", "nearest_civic", "fuzzy_street"])
  .nullable()
  .describe('"exact", "nearest_civic" (number not in the list, nearest one used) or "fuzzy_street" (street matched loosely); null when no single address was found');
const StatusEnum = z.enum(["found", "ambiguous", "not_found"]);

/** Fields every address-based tool returns, in the same shape. */
const AddressFields = {
  status: StatusEnum.describe('"found", "ambiguous" (several addresses match: ask which one) or "not_found"'),
  message: Message,
  address: AddressSchema.nullable().describe("The address used; null when none was found or several match"),
  match: MatchEnum,
  notes: z.array(z.string()).describe("Notes on how the address was matched"),
  candidates: z.array(AddressSchema).describe("When status is ambiguous: the addresses that match"),
  suggestions: z.array(z.string()).describe("When status is not_found: streets or districts that come close"),
  source: SourceSchema,
  sources: z.array(SourceSchema).describe("Every dataset consulted, with its version date"),
};

const DistrictSchema = z.object({ number: z.string(), name: z.string() });
const ZoneSchema = z.object({
  code: z.string().describe("Zone code, e.g. T5.2-5807"),
  number: Str("Zone number (NO_ZONE); null when not given"),
  type_milieu: Str("Type of area (type de milieu); null when not given"),
});

const RoadworkSchema = z.object({
  when: z.enum(["current", "planned"]),
  distance_m: z.number(),
  type: Str("Type of work"),
  status: Str("Status in the City's data"),
  starts: Str("Start (local time)"),
  ends: Str("End (local time)"),
  remark: Str("Remark"),
  nature: Str("Nature of the work"),
  alert511: Str("Québec 511 alert"),
  circulation: Str("Impact on traffic"),
  public: Str("Public flag in the data"),
  obstruction: Str("What is obstructed"),
  responsible: Str("Who is responsible"),
  location: Str("Where"),
});

const PermitSchema = z.object({
  distance_m: z.number(),
  permit_no: Str("Permit number"),
  type: Str("Permit type code"),
  type_descr: Str("Permit type"),
  category: Str("Category"),
  building_type: Str("Building type"),
  issued: Str("Issue date (YYYY-MM-DD)"),
  structure: Str("Structure"),
  fee: Num("Permit fee in dollars (COUT_PERMIS), not the cost of the work"),
  fee_note: z.string(),
  floors: Num("Number of floors"),
  units: Num("Number of units"),
  area: Num("Area"),
  contractor: Str("Contractor"),
  permit_address: Str("Address written on the permit (not the address looked up)"),
  ex_ville: Str("Ex-ville on the permit"),
  occupancy_start: Str("Occupancy start"),
  occupancy_end: Str("Occupancy end"),
});

const ZoningFlagSchema = z.object({ field: z.string(), label: z.string(), value: z.string(), name: Str("Name of the territory; null when not given") });

/** Output schemas of every tool, by tool name. Every field is always present; null means unknown or not applicable. */
export const OUTPUT_SCHEMAS = {
  [`${TOOL_PREFIX}_search_documents`]: z.object({
    status: z.enum(["found", "not_found"]),
    message: Message,
    query: z.string(),
    match_strength: z
      .enum(["strong", "weak"])
      .nullable()
      .describe('"strong" when at least one result contains the query\'s identifier (e.g. L-13022) or its distinctive words, "weak" when none does (the results are only the nearest ones and may be off topic); null when there are no results, or not checked because the query is not in French'),
    identifiers: z.array(z.string()).describe("Identifiers found in the query, such as by-law numbers (L-13022) or contract codes (DOS-3484); exact matches rank first"),
    results: z.array(
      DocSchema.extend({
        snippets: z.array(z.string()).describe("Passages that match the query"),
        match_strength: z
          .enum(["strong", "weak"])
          .nullable()
          .describe('"strong" when this result contains the query\'s identifier, or its distinctive words (all but one when the query has 4 or more); else "weak"; null when not checked because the query is not in French'),
        matched_identifier: Str("The query identifier found in this document's title, URL or text; null when none"),
        missing_terms: z.array(z.string()).describe("Query identifiers and distinctive words not found in the title, summary or matched passages"),
      }),
    ),
    ...Paging,
    degraded: z.boolean().describe("True when semantic search was unavailable and only keyword matches were used"),
    source: SourceSchema,
  }),
  [`${TOOL_PREFIX}_list_updates`]: z.object({
    status: z.enum(["found", "not_found"]),
    message: Message,
    since: z.string().describe("First day covered (YYYY-MM-DD)"),
    kinds: z.array(kindEnum),
    results: z.array(DocSchema),
    updated: z
      .array(z.object({ id: z.string(), title: z.string(), kind: kindEnum, kind_label: z.string(), url: z.string(), updated_at: Str("When the change was seen (ISO timestamp)") }))
      .describe("Documents whose content changed since `since` (first page only)"),
    ...Paging,
    source: SourceSchema,
  }),
  [`${TOOL_PREFIX}_get_document`]: z.object({
    status: z.enum(["found", "not_found", "not_indexed"]).describe('"found", "not_found" (no such id or URL) or "not_indexed" (known but no text, see message)'),
    message: Message,
    document: DocSchema.nullable().describe("The document; null when not found"),
    text: Str("This part of the text; null when not found or not indexed"),
    total: z.number().int().describe("Length of the whole text in characters; 0 when there is no text"),
    offset: z.number().int().describe("Character offset of this part"),
    next_offset: z.number().int().nullable().describe("Character offset of the next part; null at the end"),
    has_more: z.boolean(),
    source: SourceSchema,
  }),
  [`${TOOL_PREFIX}_resolve_address`]: z.object({
    ...AddressFields,
    district: DistrictSchema.extend({ councillor: Str("Councillor's name; null when not given") }).nullable().describe("Electoral district and councillor; null when unknown"),
    planning_sector: DistrictSchema.nullable().describe("Planning sector; null when unknown"),
    zone: ZoneSchema.nullable().describe("Zone under the Code de l'urbanisme; null when unknown"),
    coordinates: z.object({ x: z.number(), y: z.number(), crs: z.string() }).nullable(),
    lot_number: z.null().describe("Always null: the lot (cadastre) number isn't in the City's address open data"),
    lot_note: z.string(),
  }),
  [`${TOOL_PREFIX}_get_councillor`]: z.object({
    ...AddressFields,
    district: DistrictSchema.nullable().describe("Electoral district; null when not found"),
    councillor: Str("Councillor's name; null when not found"),
    phone: Str("Councillor's phone; null when not given"),
    email: Str("Councillor's email; null when not given"),
  }),
  [`${TOOL_PREFIX}_get_zoning`]: z.object({
    ...AddressFields,
    zone: ZoneSchema.nullable().describe("Zone in force; null when not found"),
    flags: z.array(ZoningFlagSchema).describe("Special territories flagged at this zone"),
    attributes: z.record(z.string(), z.string()).nullable().describe("All fields of the zone in the dataset; null when no zone"),
    bylaw_documents: z.array(DocSchema).describe("Indexed by-law documents to read for this zone"),
    disclaimer: z.string(),
  }),
  [`${TOOL_PREFIX}_get_roadwork`]: z.object({
    ...AddressFields,
    radius_m: z.number().int(),
    today: z.string().describe("Today in Laval (YYYY-MM-DD)"),
    results: z.array(RoadworkSchema).describe("Nearest first, at most 100"),
    total: z.number().int(),
    truncated: z.boolean().describe("True when more obstructions exist than are returned"),
  }),
  [`${TOOL_PREFIX}_list_permits_near`]: z.object({
    ...AddressFields,
    radius_m: z.number().int(),
    since: z.string().describe(`First issue date covered (YYYY-MM-DD); never before ${OPENDATA.permitsSince}`),
    results: z.array(PermitSchema),
    ...Paging,
    truncated: z.boolean().describe("True when the radius held more permits than could be read"),
    coverage: Str("Share of permits that could be placed by address; null when unknown"),
  }),
  [`${TOOL_PREFIX}_neighbourhood_guide`]: z.object({
    status: StatusEnum.describe('"found", "ambiguous" (several addresses or areas match: ask which one, see candidates) or "not_found"'),
    message: Message,
    place: z
      .object({
        kind: z.enum(["address", "ex_ville", "district", "sector"]).describe("What the guide is for"),
        label: z.string().describe("The address, ex-ville, district or sector, as published"),
        address: AddressSchema.nullable().describe("The address used; null in area mode"),
        ex_ville: Str("Ex-ville (former town, a neighbourhood today); null for a district or sector"),
        district: DistrictSchema.nullable().describe("Electoral district; null when unknown or for an ex-ville or sector"),
        planning_sector: DistrictSchema.nullable().describe("Planning sector; null when unknown or for a district"),
        name_match: z.enum(["exact", "approximate"]).nullable().describe('For an area: "exact", or "approximate" when the name was read loosely (see notes); null for an address'),
      })
      .nullable()
      .describe("The place the guide is for; null when not found or ambiguous"),
    match: MatchEnum,
    notes: z.array(z.string()).describe("How the address or area name was read"),
    candidates: z
      .array(
        z.object({
          kind: z.enum(["address", "ex_ville", "district", "sector"]),
          label: z.string(),
          input: z.string().describe("Value to pass back as address or area to pick this one"),
        }),
      )
      .describe("When status is ambiguous: what matches. For an area found under one meaning, the other places with the same name"),
    suggestions: z.array(z.string()).describe("When status is not_found: names to try"),
    radius_m: z.number().int().describe("Search radius around the address in metres; not used for an area"),
    representation: z
      .object({ district: DistrictSchema, councillor: Str("Councillor's name"), phone: Str("Councillor's phone"), email: Str("Councillor's email") })
      .nullable()
      .describe("City councillor for the address or district; null for an ex-ville or sector (several districts), or when unknown"),
    places: z
      .array(
        z.object({
          category: z.enum(CATEGORY_IDS),
          label: z.string(),
          count: z.number().int().describe("Sites in this category within the radius or area (may be more than the items listed)"),
          items: z
            .array(
              z.object({
                name: z.string().describe("Site name as published"),
                type: Str("Site type (Parc, Centre communautaire, Aréna, École...)"),
                facilities: z.array(z.string()).describe("Facility types at the site for this category"),
                address_label: Str("Address of the site; null when the data gives none"),
                civic: Num("Civic number; null when not given"),
                street: Str("Street; null when not given"),
                phone: Str("Leisure phone number listed for the site's sector; null when not given"),
                distance_m: Num("Distance from the address in metres; null in area mode or when the site couldn't be placed"),
                bookable: z.boolean().nullable().describe("false when at least one of the facilities can be used without booking, true when they all need a booking, null when the data doesn't say"),
                location_match: z.enum(["exact", "nearest_civic"]).nullable().describe('How the site was placed: "exact" address, "nearest_civic" (nearest number on its street), or null when it couldn\'t be placed'),
              }),
            )
            .describe("Nearest first with an address, by name for an area; at most 10"),
        }),
      )
      .describe("One entry per category asked for (all by default), from the leisure-site data"),
    bike_paths: z
      .object({
        nearest_distance_m: Num("Distance to the nearest cycling or walking path in metres; null when none within 3 km or the radius"),
        length_km_within_radius: Num("Length of paths within the radius, in km"),
        types: z.array(z.string()).describe("Path types within the radius (Bande cyclable, Piste cyclable...), longest first"),
      })
      .nullable()
      .describe("Cycling and walking paths near the address; null in area mode or when the data isn't loaded"),
    roadwork: z
      .object({
        count_within_radius: z.number().int().describe("Current and planned road obstructions within the radius"),
        next_ending: Str("Soonest end date among them (YYYY-MM-DD); null when none has an end date"),
      })
      .nullable()
      .describe(`Roadwork near the address (details: ${TOOL_PREFIX}_get_roadwork); null in area mode or when the data isn't loaded`),
    city_news: z.array(DocSchema).describe("Up to 5 press releases and public notices from the last 60 days that mention the place, newest first"),
    newcomer_links: z
      .array(z.object({ topic: z.string().describe("Search used (French)"), id: z.string(), title: z.string(), url: z.string(), date: Str("Date of the page; null when unknown") }))
      .describe("laval.ca pages on newcomer topics from the index; a topic without a close match is left out"),
    not_available: z
      .array(z.object({ topic: z.string(), note: z.string(), see_url: Str("laval.ca page from newcomer_links on this topic; null when none") }))
      .describe("Things people often ask that the City doesn't publish as open data"),
    data_notes: z.array(z.string()).describe("Caveats on the data, such as its age"),
    documents_source: SourceSchema.describe("The laval.ca document index used for city_news and newcomer_links"),
    source: SourceSchema,
    sources: z.array(SourceSchema).describe("Every dataset consulted, with its version date"),
  }),
} as const;
type ToolName = keyof typeof OUTPUT_SCHEMAS;
type Out<N extends string> = `${typeof TOOL_PREFIX}_${N}` extends ToolName ? z.infer<(typeof OUTPUT_SCHEMAS)[`${typeof TOOL_PREFIX}_${N}`]> : never;

function dateLabel(d: DocRow): string {
  if (!d.published_on) return "date unknown";
  if (d.date_precision === "month") {
    return new Date(`${d.published_on}T12:00:00Z`).toLocaleDateString("en-CA", { month: "long", year: "numeric", timeZone: "UTC" });
  }
  if (d.date_precision === "year") return d.published_on.slice(0, 4);
  return d.published_on;
}

function docJson(d: DocRow): DocOut {
  const date = d.published_on || null;
  return {
    id: d.id,
    title: d.title,
    url: d.url,
    kind: d.kind,
    kind_label: KIND_LABELS[d.kind]?.en ?? d.kind,
    date,
    date_precision: date && (DATE_PRECISIONS as readonly string[]).includes(d.date_precision ?? "") ? (d.date_precision as DatePrecision) : null,
    updated_at: isoTimestamp(d.source_modified),
    indexed_at: isoTimestamp(d.indexed_at),
    parent_id: d.parent_id ?? null,
    summary: d.summary || null,
    other_language_url: d.alt_url || null,
    category: d.category || null,
    language: d.lang,
  };
}

/** lastModified for a document: its update time, else its index time, else its publication date. */
const lastModifiedOf = (d: DocRow): string | null => isoTimestamp(d.source_modified) ?? isoTimestamp(d.indexed_at) ?? isoTimestamp(d.published_on);

/** The laval.ca document index as a source. */
const siteSource = (lastRun: { at: string } | null) => ({
  dataset: null,
  site: SITE_ORIGIN,
  url: SITE_ORIGIN,
  version_date: null,
  retrieved_at: isoTimestamp(lastRun?.at),
  licence: null,
  publisher: `Ville de ${CITY_NAME}`,
});

/** Shrink the number of items until the rendering fits; never cut text mid-item. */
function fit<T>(items: T[], render: (xs: T[]) => string): { text: string; shown: number } {
  let n = items.length;
  let text = render(items);
  while (text.length > CHARACTER_LIMIT && n > 1) {
    n = Math.max(1, Math.floor(n * 0.7));
    text = render(items.slice(0, n));
  }
  return { text, shown: n };
}

/** Custom scheme: laval.ca blocks automated clients, so clients can't fetch https:// resources themselves. */
export const docUri = (id: string) => `laval://document/${id}`;
const DOC_ID = /^[0-9a-f]{16}$/;
/** Resource reads stay well under claude.ai's ~150k-character result limit; the rest pages through the tool. */
export const RESOURCE_TEXT_LIMIT = CHARACTER_LIMIT * 4;
const MARKDOWN = "text/markdown";

const HOUR = 3_600_000;
/** Cache hints (2026-07-28 caching utility). Nothing here depends on who asks, so all are public. */
export const CACHE_HINTS = {
  "server/discover": { ttlMs: 24 * HOUR, cacheScope: "public" },
  "tools/list": { ttlMs: 24 * HOUR, cacheScope: "public" },
  "prompts/list": { ttlMs: 24 * HOUR, cacheScope: "public" },
  "resources/templates/list": { ttlMs: 24 * HOUR, cacheScope: "public" },
  "resources/list": { ttlMs: HOUR, cacheScope: "public" },
  "resources/read": { ttlMs: 10 * 60_000, cacheScope: "public" },
} as const;

const NOT_INDEXED: Record<string, string> = {
  pending: "is not indexed yet",
  gone: "was removed from laval.ca",
  empty: "has no extractable text",
  error: "could not be retrieved",
  too_large: "is too large to index",
};
/**
 * Why an empty document has no text, from its stored error. Rows from before 2026-11-15 say
 * "no extractable text (scanned PDF?)", which would repeat the status wording.
 */
function emptyReason(error: string | null): string | null {
  if (!error) return null;
  const old = /^no extractable text\s*(?:\((.*)\))?$/i.exec(error.trim());
  if (!old) return error;
  if (!old[1]) return null;
  return /^scanned PDF\?$/i.test(old[1]) ? "possibly a scanned PDF, or a page with only a title" : old[1];
}
const notIndexed = (d: DocRow) => {
  const why = d.status === "empty" ? emptyReason(d.error) : null;
  return `This document ${NOT_INDEXED[d.status] ?? `is ${d.status}`}${why ? ` (${why})` : ""}. Original link: ${d.url}`;
};

type Link = { type: "resource_link"; uri: string; name: string; title: string; mimeType: string; annotations?: { lastModified: string } };
const linkTo = (d: DocRow): Link => {
  const lastModified = lastModifiedOf(d);
  return { type: "resource_link", uri: docUri(d.id), name: d.id, title: d.title, mimeType: MARKDOWN, ...(lastModified ? { annotations: { lastModified } } : {}) };
};

/** A normal result: the text block (markdown, or the JSON itself), the structured content, then resource links. */
const ok = (text: string, structured: Record<string, unknown>, links: Link[] = []) => ({
  content: [{ type: "text" as const, text }, ...links],
  structuredContent: structured,
});
/** The text block is the JSON when asked for, else the markdown. */
const reply = (format: "markdown" | "json", payload: Record<string, unknown>, markdown: () => string, links: Link[] = []) =>
  format === "json" ? ok(JSON.stringify(payload), payload, links) : ok(markdown(), payload, links);

/** A document as markdown: header with the official URL, then (up to `max`) its text. */
function documentMarkdown(d: DocRow, text: string, max = RESOURCE_TEXT_LIMIT): string {
  const { part, next } = cutAtParagraph(text, 0, max);
  return `# ${d.title}\n${KIND_LABELS[d.kind].en} · ${dateLabel(d)} · ${d.url}\n\n${part}${
    next !== null ? `\n\n_Truncated at ${part.length} of ${text.length} characters: read the rest with ${TOOL_PREFIX}_get_document (id ${d.id}, offset=${next})._` : ""
  }`;
}

type UpdatesArgs = { since: string; kinds: Kind[]; include_updated: boolean; limit: number; offset: number };
async function loadUpdates(store: Store, a: UpdatesArgs) {
  const { rows, total } = await store.listUpdates({ since: a.since, kinds: a.kinds, limit: a.limit, offset: a.offset });
  const updated =
    a.include_updated && a.offset === 0
      ? (await store.recentChanges({ since: a.since, kinds: a.kinds, change: "updated", limit: 20 })).filter((c, i, all) => all.findIndex((x) => x.doc_id === c.doc_id) === i)
      : [];
  const lastRun = await store.getJson<{ at: string }>("last_run");
  const nextOffset = a.offset + rows.length < total ? a.offset + rows.length : null;
  return { ...a, rows, total, updated, lastRun, nextOffset };
}

function updatesMarkdown(u: Awaited<ReturnType<typeof loadUpdates>>): { text: string; shown: number } {
  if (!u.rows.length && !u.updated.length) {
    return { text: `Nothing indexed since ${u.since} for ${u.kinds.join(", ")}. Index last refreshed: ${u.lastRun?.at ?? "never"}. Try an earlier \`since\`, or check ${SITE_ORIGIN}.`, shown: 0 };
  }
  const { text, shown } = fit(u.rows, (xs) =>
    [
      `**${u.total} document(s) since ${u.since}** (index refreshed ${u.lastRun?.at?.slice(0, 16).replace("T", " ") ?? "never"} UTC)`,
      ...xs.map((d) => `- ${dateLabel(d)} · ${KIND_LABELS[d.kind].en} · **${d.title}**${d.summary ? `: ${d.summary.slice(0, 300)}` : ""}\n  ${d.url} · id \`${d.id}\``),
      u.updated.length ? `\n**Updated since ${u.since}:**\n${u.updated.map((x) => `- ${x.at.slice(0, 10)} · ${x.title}\n  ${x.url}`).join("\n")}` : "",
      u.nextOffset !== null ? `\n_More: call again with offset=${u.offset + xs.length}._` : "",
    ].join("\n"),
  );
  return { text: shown < u.rows.length ? `${text}\n_(${u.rows.length - shown} more omitted for length; use offset=${u.offset + shown}.)_` : text, shown };
}

const DEFAULT_UPDATE_KINDS: Kind[] = ["news_release", "public_notice", "council_document"];
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const UNAVAILABLE = `The ${CITY_NAME} information service is temporarily unavailable. Please try again later, or contact the City directly: ${CITY_PHONE} / ${SITE_ORIGIN}.`;

function unexpected(e: unknown) {
  logErrorName("tool error", e);
  return fail(UNAVAILABLE);
}

/**
 * For resource, prompt and completion handlers: protocol errors pass through; anything else is logged by
 * name only and becomes a generic -32603, or `fallback` when one is given (completions never throw).
 */
async function guard<T>(tag: string, fn: () => Promise<T>, fallback?: T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (fallback === undefined && e instanceof ProtocolError) throw e;
    logErrorName(tag, e);
    if (fallback !== undefined) return fallback;
    throw new ProtocolError(ProtocolErrorCode.InternalError, UNAVAILABLE);
  }
}

export function buildServer(env: Env, origin: string): McpServer {
  const server = new McpServer(
    {
      name: `${TOOL_PREFIX}-mcp`,
      title: `${CITY_NAME} (unofficial)`,
      version: "0.2.0",
      description: `Unofficial search over public documents from ${SITE_ORIGIN}: news, public notices, by-laws and council documents. Not affiliated with the City of ${CITY_NAME}.`,
      websiteUrl: origin,
      icons: [{ src: `${origin}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }],
    },
    { instructions: INSTRUCTIONS, cacheHints: CACHE_HINTS },
  );
  const store = new Store(env.DB);

  server.registerTool(
    `${TOOL_PREFIX}_search_documents`,
    {
      title: `Search ${CITY_NAME} documents`,
      description: [
        `Searches every document indexed from ${SITE_ORIGIN}: press releases, public notices (avis publics), by-laws, council and executive-committee documents, service pages and their PDFs.`,
        `Use it for any question about what the City has published, in any language; French terms often match best because most documents are in French.`,
        `Do not use it for the newest items with no particular subject (use ${TOOL_PREFIX}_list_updates), to read a whole document (use ${TOOL_PREFIX}_get_document with the id), or for facts about a street address (use the address tools such as ${TOOL_PREFIX}_resolve_address).`,
        `Returns the best documents with snippets, official URLs to cite, dates and paging fields (total, offset, next_offset, has_more).`,
        `Identifiers in the query, such as by-law numbers (L-13022), contract codes (DOS-3484) or resolutions (CE-20261118-12), are matched exactly: documents with the identifier in their title or URL come first, then those with it in their text.`,
        `match_strength says how close the results are: "strong" when a result contains the identifier or the query's distinctive words, "weak" when none does, and then the results are only the nearest ones and may be off topic. It compares words, so it is only checked for queries in French or with an identifier; for another language it is null (not checked). Search with French keywords for the best results.`,
        `Snippets are short extracts: read the document before stating dates, amounts or deadlines. A null field means unknown or not applicable, and no match is a normal result with status "not_found".`,
      ].join(" "),
      inputSchema: z.strictObject({
        query: z
          .string()
          .min(2)
          .max(500)
          .describe('What to look for. The documents are mostly in French, so French keywords work best: translate the question, e.g. "permis de clôture" for "fence permit". By-law and file numbers (L-13022, DOS-3484) can be given as is'),
        kinds: z.array(kindEnum).max(6).optional().describe("Only these document types (default: all)"),
        since: dateStr.optional().describe("Only documents dated on or after this day (YYYY-MM-DD)"),
        limit: z.number().int().min(1).max(15).default(6).describe("Results per page (1 to 15, default 6)"),
        offset: z.number().int().min(0).max(60).default(0).describe("Results to skip, from next_offset (0 to 60)"),
        detail: z.enum(["concise", "detailed"]).default("concise").describe('"concise" (default) gives one snippet per result, "detailed" two longer ones'),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_search_documents`],
      annotations: { ...READ_ONLY, title: "Search documents" },
    },
    async (args) => {
      try {
        const [r, lastRun] = await Promise.all([hybridSearch(env, args), store.getJson<{ at: string }>("last_run")]);
        const n = args.detail === "detailed" ? 2 : 1;
        const need = r.hits.flatMap((h) => h.chunkIds.slice(0, n)).filter((id) => !r.texts.has(id));
        const texts = need.length ? new Map([...r.texts, ...(await store.chunkTexts(need))]) : r.texts;
        const links = r.hits.map((h) => linkTo(h.doc));
        const items = r.hits.map((h) => ({
          ...docJson(h.doc),
          snippets: h.chunkIds
            .slice(0, n)
            .map((id) => texts.get(id))
            .filter((t): t is string => !!t)
            .map((t) => snippet(t, args.query, args.detail === "detailed" ? 400 : 280)),
          match_strength: h.strength,
          matched_identifier: h.identifier,
          missing_terms: h.missingTerms,
        }));
        const nextOffset = args.offset + items.length < r.total ? args.offset + items.length : null;
        // Known documents titled with the identifier that search cannot return (no text yet, or none at all).
        const unindexed = r.unindexed.length
          ? ` Listed on laval.ca but not searchable: ${r.unindexed.map((d) => `"${d.title}" (${NOT_INDEXED[d.status] ?? d.status}, id ${d.id}) ${d.url}`).join("; ")}.`
          : "";
        const empty = `No indexed ${CITY_NAME} document matches "${args.query}"${args.kinds ? ` among ${args.kinds.join(", ")}` : ""}${args.since ? ` since ${args.since}` : ""}.${unindexed} Try other words (French terms often work best), remove filters, or use ${TOOL_PREFIX}_list_updates for recent items. The City: ${CITY_PHONE}.`;
        const top = items[0];
        const weak =
          r.strength === "weak" && top
            ? `No close match for "${args.query}": ${
                r.identifiers.length
                  ? `no indexed document contains ${r.identifiers.join(" or ")}`
                  : `no result contains all the distinctive words of the query (the first one lacks ${top.missing_terms.map((t) => `"${t}"`).join(", ")})`
              }. The results are the nearest ones and may be off topic.${unindexed} Try other words (French terms often work best), check the spelling of names and numbers, or use ${TOOL_PREFIX}_list_updates for recent items.`
            : null;
        const notChecked = items.length && !r.checked ? "Match strength not checked: the query is not in French. Most documents are in French, so French keywords usually find more." : null;
        const message = !items.length ? empty : weak ?? ([notChecked, unindexed.trim()].filter(Boolean).join(" ") || null);
        const payload: Out<"search_documents"> = {
          status: items.length ? "found" : "not_found",
          message,
          query: args.query,
          match_strength: items.length ? r.strength : null,
          identifiers: r.identifiers,
          results: items,
          total: r.total,
          offset: args.offset,
          next_offset: nextOffset,
          has_more: nextOffset !== null,
          degraded: r.degraded,
          source: siteSource(lastRun),
        };
        if (args.response_format === "json") return ok(JSON.stringify(payload), payload, links);
        if (!items.length) return ok(empty, payload);
        const { text, shown } = fit(items, (xs) =>
          [
            r.degraded ? "_Semantic search is unavailable right now: keyword matches only._\n" : "",
            message ? `**${weak ? "Weak match" : "Note"}:** ${message}\n` : "",
            ...xs.map(
              (i, n) =>
                `### ${args.offset + n + 1}. ${i.title}\n${i.kind_label} · ${i.date ? dateLabel(r.hits[n].doc) : "date unknown"} · id \`${i.id}\`${
                  i.matched_identifier ? ` · exact match: ${i.matched_identifier}` : i.match_strength === "weak" ? ` · weak match${i.missing_terms.length ? ` (missing: ${i.missing_terms.join(", ")})` : ""}` : ""
                }\n${i.url}\n${i.snippets.map((s) => `> ${s}`).join("\n>\n")}`,
            ),
            nextOffset !== null ? `\n_More results: call again with offset=${args.offset + xs.length}._` : "",
          ].join("\n\n"),
        );
        return ok(shown < items.length ? `${text}\n\n_(${items.length - shown} more omitted for length; use offset=${args.offset + shown}.)_` : text, payload, links.slice(0, shown));
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_list_updates`,
    {
      title: `What's new in ${CITY_NAME}`,
      description: [
        `Lists the newest ${CITY_NAME} documents, newest first: press releases, public notices and council documents by default.`,
        `Use it for "what's new" or "recent notices" questions, optionally limited to some document types or to a start date. It also lists documents whose content was updated since that date.`,
        `Do not use it to find documents on a subject (use ${TOOL_PREFIX}_search_documents) or to read one (use ${TOOL_PREFIX}_get_document).`,
        `It only covers what this service has indexed; the index is refreshed every day and source.retrieved_at gives the last refresh.`,
        `Dates are publication dates from laval.ca and can be null when unknown. An empty period is a normal result with status "not_found".`,
      ].join(" "),
      inputSchema: z.strictObject({
        since: dateStr.optional().describe("First day to include (YYYY-MM-DD). Default: 30 days ago"),
        kinds: z.array(kindEnum).max(6).optional().describe("Document types to include. Default: news_release, public_notice, council_document"),
        include_updated: z.boolean().default(true).describe("Also list documents whose content changed since `since` (default true)"),
        limit: z.number().int().min(1).max(50).default(15).describe("Documents per page (1 to 50, default 15)"),
        offset: z.number().int().min(0).max(500).default(0).describe("Documents to skip, from next_offset (0 to 500)"),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_list_updates`],
      annotations: { ...READ_ONLY, title: "List updates" },
    },
    async (args) => {
      try {
        const u = await loadUpdates(store, {
          since: args.since ?? daysAgo(30),
          kinds: args.kinds ?? DEFAULT_UPDATE_KINDS,
          include_updated: args.include_updated,
          limit: args.limit,
          offset: args.offset,
        });
        const links = u.rows.map(linkTo);
        const { text, shown } = updatesMarkdown(u);
        const found = u.rows.length > 0 || u.updated.length > 0;
        const payload: Out<"list_updates"> = {
          status: found ? "found" : "not_found",
          message: found ? null : text,
          since: u.since,
          kinds: u.kinds,
          results: u.rows.map(docJson),
          updated: u.updated.map((x) => ({ id: x.doc_id, title: x.title, kind: x.kind, kind_label: KIND_LABELS[x.kind]?.en ?? x.kind, url: x.url, updated_at: isoTimestamp(x.at) })),
          total: u.total,
          offset: u.offset,
          next_offset: u.nextOffset,
          has_more: u.nextOffset !== null,
          source: siteSource(u.lastRun),
        };
        if (args.response_format === "json") return ok(JSON.stringify(payload), payload, links);
        return ok(text, payload, links.slice(0, shown));
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_get_document`,
    {
      title: `Read a ${CITY_NAME} document`,
      description: [
        `Returns the extracted text of one indexed document, in parts of up to max_chars characters.`,
        `Use it with an id or laval.ca URL from ${TOOL_PREFIX}_search_documents or ${TOOL_PREFIX}_list_updates, and read the document before stating dates, amounts, deadlines or schedules.`,
        `Do not use it to find documents (use ${TOOL_PREFIX}_search_documents first). For a long document, follow next_offset until it is null.`,
        `The text is mostly in French, as published. Long by-laws are split into sections: a section has parent_id set to the whole document.`,
        `An unknown id or URL is a normal result with status "not_found" and document null; a known document without text has status "not_indexed". Null fields mean unknown or not applicable.`,
      ].join(" "),
      inputSchema: z.strictObject({
        id_or_url: z.string().min(4).max(2000).describe("Document id (16 hex characters) or its laval.ca URL, from the other tools"),
        offset: z.number().int().min(0).default(0).describe("Character offset to start from, from next_offset (default 0)"),
        max_chars: z.number().int().min(1000).max(20000).default(8000).describe("Most characters to return (1000 to 20000, default 8000)"),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_get_document`],
      annotations: { ...READ_ONLY, title: "Get document" },
    },
    async (args) => {
      try {
        const [doc, lastRun] = await Promise.all([store.getDoc(args.id_or_url.trim()), store.getJson<{ at: string }>("last_run")]);
        const base = { offset: args.offset, source: siteSource(lastRun) };
        if (!doc) {
          const message = `No indexed document with id or URL "${args.id_or_url}". Use ${TOOL_PREFIX}_search_documents to find it first.`;
          const payload: Out<"get_document"> = { status: "not_found", message, document: null, text: null, total: 0, next_offset: null, has_more: false, ...base };
          return reply(args.response_format, payload, () => message);
        }
        if (doc.status !== "indexed") {
          const message = notIndexed(doc);
          const payload: Out<"get_document"> = { status: "not_indexed", message, document: docJson(doc), text: null, total: 0, next_offset: null, has_more: false, ...base };
          return reply(args.response_format, payload, () => message);
        }
        const text = (await store.getText(doc.id)) ?? "";
        const { part, next } = cutAtParagraph(text, args.offset, args.max_chars);
        const payload: Out<"get_document"> = { status: "found", message: null, document: docJson(doc), text: part, total: text.length, next_offset: next, has_more: next !== null, ...base };
        return reply(
          args.response_format,
          payload,
          () =>
            `# ${doc.title}\n${KIND_LABELS[doc.kind].en} · ${dateLabel(doc)} · ${doc.url}\n_Characters ${args.offset}–${args.offset + part.length} of ${text.length}._\n\n${part}${next !== null ? `\n\n_Continued: call again with offset=${next}._` : ""}`,
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  registerAddressTools(server, env);
  registerResources(server, store);
  registerPrompts(server, store);
  return server;
}

// ---------- address tools (City open data on Données Québec) ----------

const NOT_LOADED = `The City of ${CITY_NAME}'s address data (open data on Données Québec) isn't loaded into this service yet, so addresses can't be looked up. Please try again later. The City can answer directly: ${CITY_PHONE}.`;
const CRS = "EPSG:32188 (NAD83 / MTM zone 8), metres";
const LOT_NOTE = "The lot (cadastre) number isn't in the City's address open data.";
const QUALITY: Record<Resolved["quality"], string> = {
  exact: "exact match",
  fuzzy_street: "street name matched loosely: check it is the right street",
  nearest_civic: "approximate: this number isn't in the City's address list, so the nearest number on the street is used",
};

const sourceLine = (s: DatasetState) => `Source: Ville de ${CITY_NAME}, Données Québec (${OPENDATA_LICENCE}), ${s.title}, updated ${s.data_date ?? "date unknown"}`;
const sourceJson = (ds: DatasetId, s: DatasetState) => ({
  dataset: s.title,
  site: null,
  url: datasetPageUrl(DATASETS[ds].pkg),
  version_date: s.data_date ?? null,
  retrieved_at: isoTimestamp(s.loaded_at),
  licence: OPENDATA_LICENCE,
  publisher: `Ville de ${CITY_NAME}`,
});
const sourcesFooter = (states: DatasetState[]) => `\n\n${states.map((s) => `_${sourceLine(s)}._`).join("\n")}`;

const addrJson = (r: AddressRow) => ({ label: addressLabel(r), civic: r.civic, letter: r.letter || null, street: r.street, ex_ville: r.ex_ville, x: r.x, y: r.y });
const candidateList = (rows: AddressRow[]) => rows.map((r) => `- ${addressLabel(r)}`).join("\n");
const fmtXY = (r: AddressRow) => `${r.x.toFixed(1)}, ${r.y.toFixed(1)}`;

/** Local date and time in Laval (the open data's dates are local). */
function lavalNow(d = new Date()): { today: string; now: string } {
  const s = d.toLocaleString("sv-SE", { timeZone: "America/Toronto", hour12: false }).replace(" ", "T");
  return { today: s.slice(0, 10), now: s.slice(0, 19) };
}

const NOT_FOUND_HINT = "Check the spelling, or add the neighbourhood (ex-ville).";
const AMBIGUOUS_HINT = "Several addresses match. Ask the user which one, then call again with that address (adding the neighbourhood / ex-ville helps)";

/** An address lookup that didn't give one address: a normal result, not an error. */
type Miss = { status: "ambiguous" | "not_found"; message: string; text: string; candidates: AddressRow[]; suggestions: string[]; notes: string[] };
type Located = { found: Resolved; addresses: DatasetState } | { miss: Miss; addresses: DatasetState } | { error: ReturnType<typeof fail> };

/** Resolves the address for the tools that need one point. Only missing data is an error. */
async function locate(od: OdStore, address: string): Promise<Located> {
  const addresses = await od.state("addresses");
  if (!addresses) return { error: fail(NOT_LOADED) };
  const r = await resolveAddress(od, address);
  if (r.status === "not_loaded") return { error: fail(NOT_LOADED) };
  if (r.status === "not_found") {
    const close = r.suggestions.length ? `\nStreets that come close:\n${r.suggestions.map((x) => `- ${x}`).join("\n")}` : "";
    return {
      miss: {
        status: "not_found",
        message: `No match in the City's address list: ${r.reason}. ${NOT_FOUND_HINT}`,
        text: `No match in the City's address list: ${r.reason}.${close}\n${NOT_FOUND_HINT}${sourcesFooter([addresses])}`,
        candidates: [],
        suggestions: r.suggestions,
        notes: [],
      },
      addresses,
    };
  }
  if (r.status === "ambiguous") {
    return {
      miss: {
        status: "ambiguous",
        message: `${AMBIGUOUS_HINT}.`,
        text: `${AMBIGUOUS_HINT}:\n${candidateList(r.candidates)}${r.notes.length ? `\n_${r.notes.join("; ")}._` : ""}${sourcesFooter([addresses])}`,
        candidates: r.candidates,
        suggestions: [],
        notes: r.notes,
      },
      addresses,
    };
  }
  return { found: r, addresses };
}

const foundPart = (f: Resolved) => ({
  status: "found" as const,
  message: null,
  address: addrJson(f.match),
  match: f.quality,
  notes: f.notes,
  candidates: f.candidates.map(addrJson),
  suggestions: [] as string[],
});
const missPart = (m: Miss) => ({
  status: m.status,
  message: m.message,
  address: null,
  match: null,
  notes: m.notes,
  candidates: m.candidates.map(addrJson),
  suggestions: m.suggestions,
});

const matchHeader = (f: Resolved) => `**${addressLabel(f.match)}** (${QUALITY[f.quality]}${f.notes.length ? `; ${f.notes.join("; ")}` : ""})`;

/** A polygon layer lookup that is simply skipped when that dataset isn't loaded. */
async function layerAt(od: OdStore, ds: "districts" | "zoning" | "sectors", r: AddressRow): Promise<{ state: DatasetState | null; hit: PolygonHit | null }> {
  const state = await od.state(ds);
  if (!state) return { state: null, hit: null };
  const layer = ds === "districts" ? "district" : ds === "zoning" ? "zoning" : "sector";
  const hits = await od.polygonsAt(layer, state.version, [r.x, r.y]);
  return { state, hit: hits[0] ?? null };
}

const zoneJson = (hit: PolygonHit) => ({ code: hit.id, number: hit.attrs.NO_ZONE || null, type_milieu: hit.attrs.TYPE_MILIE || null });

/** Zoning flags in plain language. The PI_* fields mark particular territories (PIIA and others) per the dataset's description. */
const ZONING_FLAGS: { key: string; label: string; name?: string }[] = [
  { key: "PI_CV", label: "centre-ville territory" },
  { key: "PI_TER_PAT", label: "heritage territory (territoire patrimonial)", name: "NM_TER_PAT" },
  { key: "PI_GR_ARTE", label: "major artery (grande artère)" },
  { key: "PI_ENS_BAT", label: "building ensemble (ensemble bâti)", name: "NM_ENS_BAT" },
  { key: "PI_AGR_URB", label: "urban agriculture (agriculture urbaine)" },
  { key: "PI_SECT_MV", label: "special sector (field PI_SECT_MV)" },
];
const isNo = (v: string | undefined) => !v || /^(non|hors|n\/?a|aucun)/i.test(v.normalize("NFD").replace(/\p{M}+/gu, "").trim());

export function zoningFlags(attrs: Record<string, string>): { field: string; label: string; value: string; name: string | null }[] {
  return ZONING_FLAGS.filter((f) => !isNo(attrs[f.key])).map((f) => ({
    field: f.key,
    label: f.label,
    value: attrs[f.key],
    name: f.name && !isNo(attrs[f.name]) ? attrs[f.name] : null,
  }));
}

const ZONING_DISCLAIMER = `Permitted uses, setbacks, height and lot coverage for this zone are set by the City's Code de l'urbanisme, not by this map data. This is not legal advice: confirm with the City (${CITY_PHONE}) before any project.`;

const money = (n: number | null) => (n === null ? null : `${n.toLocaleString("en-CA", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} $`);
const yearsAgo = (n: number) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.toISOString().slice(0, 10);
};

const ADDRESS_NULLS = `If the address isn't found, status is "not_found" with suggestions; if several addresses match, status is "ambiguous" with candidates to choose from. Both are normal results, and null fields mean unknown or not applicable.`;
const OPEN_DATA_NOTE = `The data is the City's open data on Données Québec (CC-BY 4.0): cite source and its version_date.`;

function registerAddressTools(server: McpServer, env: Env) {
  const od = new OdStore(env.DB);
  const address = z.string().min(3).max(300).describe('A street address in Laval with a civic number, e.g. "1 place du Souvenir" or "209A boul. Curé-Labelle, Sainte-Rose"');

  server.registerTool(
    `${TOOL_PREFIX}_resolve_address`,
    {
      title: `Look up a ${CITY_NAME} address`,
      description: [
        `Finds an address in the City of ${CITY_NAME}'s official address list and returns its ex-ville, electoral district and councillor, planning sector, zone code and MTM-8 coordinates, with the match quality.`,
        `Use it to check an address or to get an overview of it in one call.`,
        `Do not use it for the councillor's phone and email (use ${TOOL_PREFIX}_get_councillor), zoning details and by-laws (use ${TOOL_PREFIX}_get_zoning), roadwork (use ${TOOL_PREFIX}_get_roadwork) or permits (use ${TOOL_PREFIX}_list_permits_near).`,
        ADDRESS_NULLS,
        `The lot (cadastre) number isn't in this data, so lot_number is always null. ${OPEN_DATA_NOTE}`,
      ].join(" "),
      inputSchema: z.strictObject({ address, response_format: format }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_resolve_address`],
      annotations: { ...READ_ONLY, title: "Resolve address" },
    },
    async (args) => {
      try {
        const loc = await locate(od, args.address);
        if ("error" in loc) return loc.error;
        const addrSource = sourceJson("addresses", loc.addresses);
        const empty = { district: null, planning_sector: null, zone: null, coordinates: null, lot_number: null, lot_note: LOT_NOTE, source: addrSource, sources: [addrSource] };
        if ("miss" in loc) {
          const payload: Out<"resolve_address"> = { ...missPart(loc.miss), ...empty };
          return reply(args.response_format, payload, () => loc.miss.text);
        }
        const r = loc.found;
        const m = r.match;
        const [district, zoning, sector] = await Promise.all([layerAt(od, "districts", m), layerAt(od, "zoning", m), layerAt(od, "sectors", m)]);
        const used = [loc.addresses, district.state, sector.state, zoning.state].filter((s): s is DatasetState => !!s);
        const payload: Out<"resolve_address"> = {
          ...foundPart(r),
          district: district.hit ? { number: district.hit.attrs.number, name: district.hit.attrs.name, councillor: district.hit.attrs.councillor || null } : null,
          planning_sector: sector.hit ? { number: sector.hit.attrs.number, name: sector.hit.attrs.name } : null,
          zone: zoning.hit ? zoneJson(zoning.hit) : null,
          coordinates: { x: m.x, y: m.y, crs: CRS },
          lot_number: null,
          lot_note: LOT_NOTE,
          source: addrSource,
          sources: [
            addrSource,
            ...(district.state ? [sourceJson("districts", district.state)] : []),
            ...(sector.state ? [sourceJson("sectors", sector.state)] : []),
            ...(zoning.state ? [sourceJson("zoning", zoning.state)] : []),
          ],
        };
        const na = (s: DatasetState | null) => (s ? "not found at this point" : "data not loaded yet");
        return reply(
          args.response_format,
          payload,
          () =>
            [
              matchHeader(r),
              `- Ex-ville: ${m.ex_ville}`,
              `- Electoral district: ${district.hit ? `${district.hit.attrs.number} – ${district.hit.attrs.name}; councillor ${district.hit.attrs.councillor} (contact: ${TOOL_PREFIX}_get_councillor)` : na(district.state)}`,
              `- Planning sector: ${sector.hit ? `${sector.hit.attrs.number} – ${sector.hit.attrs.name}` : na(sector.state)}`,
              `- Zone: ${zoning.hit ? `${zoning.hit.id} (type of area ${zoning.hit.attrs.TYPE_MILIE ?? "?"}; details: ${TOOL_PREFIX}_get_zoning)` : na(zoning.state)}`,
              `- Coordinates: ${fmtXY(m)} (${CRS})`,
              `- ${LOT_NOTE}`,
            ].join("\n") + sourcesFooter(used),
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_get_councillor`,
    {
      title: `${CITY_NAME} city councillor`,
      description: [
        `Returns the city councillor for an address or for an electoral district of ${CITY_NAME}: district number and name, councillor, phone and email.`,
        `Give exactly one of address or district; giving both or neither is an error.`,
        `Do not use it for the mayor or for council decisions (use ${TOOL_PREFIX}_search_documents with kinds ["council_document"]).`,
        `The names come from the district data of the last municipal election, so after an election or a by-election they can be out of date.`,
        `${ADDRESS_NULLS} An unknown district name is also "not_found", with the district list in suggestions. ${OPEN_DATA_NOTE}`,
      ].join(" "),
      inputSchema: z.strictObject({
        address: address.optional().describe('A street address in Laval, e.g. "1 place du Souvenir". Give this or district, not both'),
        district: z
          .union([z.number().int().min(1).max(99), z.string().min(1).max(100)])
          .optional()
          .describe("Electoral district number (e.g. 10) or name (e.g. \"Souvenir-Labelle\"). Give this or address, not both"),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_get_councillor`],
      annotations: { ...READ_ONLY, title: "Get councillor" },
    },
    async (args) => {
      try {
        if ((args.address === undefined) === (args.district === undefined)) return fail("Give exactly one of `address` or `district`, then call again.");
        const districts = await od.state("districts");
        if (!districts) return fail(NOT_LOADED.replace("address data", "electoral-district data"));
        const dSource = sourceJson("districts", districts);
        const empty = { district: null, councillor: null, phone: null, email: null, source: dSource };
        let hit: PolygonHit | null = null;
        let found: Resolved | null = null;
        const used: DatasetState[] = [];
        if (args.address !== undefined) {
          const loc = await locate(od, args.address);
          if ("error" in loc) return loc.error;
          const sources = [sourceJson("addresses", loc.addresses), dSource];
          if ("miss" in loc) {
            const payload: Out<"get_councillor"> = { ...missPart(loc.miss), ...empty, sources };
            return reply(args.response_format, payload, () => loc.miss.text);
          }
          found = loc.found;
          used.push(loc.addresses);
          hit = (await od.polygonsAt("district", districts.version, [found.match.x, found.match.y]))[0] ?? null;
          if (!hit) {
            const message = `${addressLabel(found.match)} isn't inside any electoral district in the City's data.`;
            const payload: Out<"get_councillor"> = { ...foundPart(found), status: "not_found", message, ...empty, sources };
            return reply(args.response_format, payload, () => `${message}${sourcesFooter([loc.addresses, districts])}`);
          }
        } else {
          const all = await od.polygonList("district", districts.version);
          const q = String(args.district).trim();
          const key = placeKey(q);
          hit = all.find((d) => d.id === q || String(Number(d.id)) === q) ?? all.find((d) => placeKey(d.attrs.name) === key) ?? null;
          if (!hit) {
            const close = all.filter((d) => key && placeKey(d.attrs.name).includes(key));
            if (close.length === 1) hit = close[0];
            else {
              const list = (close.length ? close : all).map((d) => `${d.attrs.number} – ${d.attrs.name}`);
              const message = `No electoral district "${q}". Call again with a district number or one of the names in suggestions.`;
              const payload: Out<"get_councillor"> = { ...missPart({ status: "not_found", message, text: "", candidates: [], suggestions: list, notes: [] }), ...empty, sources: [dSource] };
              return reply(args.response_format, payload, () => `No electoral district "${q}". Districts:\n${list.map((x) => `- ${x}`).join("\n")}${sourcesFooter([districts])}`);
            }
          }
        }
        used.push(districts);
        const a = hit.attrs;
        const payload: Out<"get_councillor"> = {
          ...(found ? foundPart(found) : { status: "found" as const, message: null, address: null, match: null, notes: [], candidates: [], suggestions: [] }),
          district: { number: a.number, name: a.name },
          councillor: a.councillor || null,
          phone: a.phone || null,
          email: a.email || null,
          source: dSource,
          sources: [...(found ? [sourceJson("addresses", used[0])] : []), dSource],
        };
        return reply(
          args.response_format,
          payload,
          () =>
            [
              found ? matchHeader(found) : "",
              `**District ${a.number} – ${a.name}**`,
              `- Councillor: ${a.councillor}`,
              a.phone ? `- Phone: ${a.phone}` : "",
              a.email ? `- Email: ${a.email}` : "",
              `_Councillors as of the district data's date; after an election or a by-election, check with the City (${CITY_PHONE})._`,
            ]
              .filter(Boolean)
              .join("\n") + sourcesFooter(used),
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_get_zoning`,
    {
      title: `Zoning of a ${CITY_NAME} address`,
      description: [
        `Returns the zone in force at an address under ${CITY_NAME}'s Code de l'urbanisme: zone code and number, type of area (type de milieu), special territories such as centre-ville or heritage, and the most relevant indexed by-law documents to read.`,
        `Use it for "what zone is this address in" questions, then read the by-law documents with ${TOOL_PREFIX}_get_document for the rules.`,
        `Do not use it for permitted uses, setbacks or heights by themselves: those are in the Code de l'urbanisme, which ${TOOL_PREFIX}_search_documents with kinds ["by_law"] can find. For an overview of an address, use ${TOOL_PREFIX}_resolve_address.`,
        `The flag labels are a plain-language reading of the dataset's PI_* fields. This is not legal advice.`,
        `${ADDRESS_NULLS} A point outside every zone is "not_found" with zone null. ${OPEN_DATA_NOTE}`,
      ].join(" "),
      inputSchema: z.strictObject({ address, response_format: format }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_get_zoning`],
      annotations: { ...READ_ONLY, title: "Get zoning" },
    },
    async (args) => {
      try {
        const zoningState = await od.state("zoning");
        if (!zoningState) return fail(NOT_LOADED.replace("address data", "zoning data"));
        const loc = await locate(od, args.address);
        if ("error" in loc) return loc.error;
        const zSource = sourceJson("zoning", zoningState);
        const sources = [sourceJson("addresses", loc.addresses), zSource];
        const empty = { zone: null, flags: [], attributes: null, bylaw_documents: [], disclaimer: ZONING_DISCLAIMER, source: zSource, sources };
        if ("miss" in loc) {
          const payload: Out<"get_zoning"> = { ...missPart(loc.miss), ...empty };
          return reply(args.response_format, payload, () => loc.miss.text);
        }
        const m = loc.found.match;
        const hit = (await od.polygonsAt("zoning", zoningState.version, [m.x, m.y]))[0] ?? null;
        const used = [loc.addresses, zoningState];
        if (!hit) {
          const message = `${addressLabel(m)} isn't inside any zone in the City's zoning data.`;
          const payload: Out<"get_zoning"> = { ...foundPart(loc.found), status: "not_found", message, ...empty };
          return reply(args.response_format, payload, () => `${message}${sourcesFooter(used)}`);
        }
        const type = hit.attrs.TYPE_MILIE ?? "";
        const flags = zoningFlags(hit.attrs);
        let bylaws: { doc: DocRow }[] = [];
        try {
          bylaws = (await hybridSearch(env, { query: `Code de l'urbanisme type de milieu ${type}`.trim(), kinds: ["by_law"], limit: 3, offset: 0 })).hits;
        } catch (e) {
          logErrorName("zoning bylaw search failed", e);
        }
        const links = bylaws.map((h) => linkTo(h.doc));
        const payload: Out<"get_zoning"> = {
          ...foundPart(loc.found),
          zone: zoneJson(hit),
          flags,
          attributes: hit.attrs,
          bylaw_documents: bylaws.map((h) => docJson(h.doc)),
          disclaimer: ZONING_DISCLAIMER,
          source: zSource,
          sources,
        };
        return reply(
          args.response_format,
          payload,
          () =>
            [
              matchHeader(loc.found),
              `- Zone: **${hit.id}**${hit.attrs.NO_ZONE ? ` (zone number ${hit.attrs.NO_ZONE})` : ""}`,
              `- Type of area (type de milieu): ${type || "not given"}`,
              flags.length
                ? `- Special territories: ${flags.map((f) => `${f.label}${f.name ? `: ${f.name}` : ""}`).join("; ")}`
                : "- Special territories: none flagged",
              flags.length ? "_Labels are our reading of the dataset's PI_* fields (particular territories such as PIIA); the exact rules are in the Code de l'urbanisme._" : "",
              bylaws.length
                ? `\n**By-law documents to read** (use ${TOOL_PREFIX}_get_document):\n${bylaws.map((h) => `- ${h.doc.title} · ${dateLabel(h.doc)} · ${h.doc.url} · id \`${h.doc.id}\``).join("\n")}`
                : `\nSearch the by-laws with ${TOOL_PREFIX}_search_documents (kinds=["by_law"], e.g. "Code de l'urbanisme ${type}").`,
              `\n${ZONING_DISCLAIMER}`,
            ]
              .filter(Boolean)
              .join("\n") + sourcesFooter(used),
          links,
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_get_roadwork`,
    {
      title: `Roadwork near a ${CITY_NAME} address`,
      description: [
        `Lists current and upcoming road obstructions (roadwork, closures, detours) within a radius of an address, nearest first, with dates, impact on traffic, location and who is responsible.`,
        `Use it for "is there roadwork near this address" questions.`,
        `Do not use it for building permits (use ${TOOL_PREFIX}_list_permits_near) or for news about a project (use ${TOOL_PREFIX}_search_documents).`,
        `The City's data is refreshed daily and is entered mainly during the construction season, so an empty list doesn't prove there is no work. Start and end times are local Laval times.`,
        `No obstruction nearby is a normal result with status "found" and an empty results list. ${ADDRESS_NULLS} ${OPEN_DATA_NOTE}`,
      ].join(" "),
      inputSchema: z.strictObject({
        address,
        radius_m: z.number().int().min(100).max(3000).default(500).describe("Search radius in metres (100 to 3000, default 500)"),
        include_planned: z.boolean().default(true).describe("Also list obstructions that haven't started yet (default true)"),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_get_roadwork`],
      annotations: { ...READ_ONLY, title: "Get roadwork" },
    },
    async (args) => {
      try {
        const roadState = await od.state("roadwork");
        if (!roadState) return fail(NOT_LOADED.replace("address data", "roadwork data"));
        const loc = await locate(od, args.address);
        if ("error" in loc) return loc.error;
        const t = lavalNow();
        const rSource = sourceJson("roadwork", roadState);
        const base = { radius_m: args.radius_m, today: t.today, source: rSource, sources: [sourceJson("addresses", loc.addresses), rSource] };
        if ("miss" in loc) {
          const payload: Out<"get_roadwork"> = { ...missPart(loc.miss), ...base, results: [], total: 0, truncated: false };
          return reply(args.response_format, payload, () => loc.miss.text);
        }
        const m = loc.found.match;
        const { rows, capped } = await od.roadworkNear(roadState.version, [m.x, m.y], args.radius_m, { ...t, includePlanned: args.include_planned });
        const used = [loc.addresses, roadState];
        const items = rows.map((r) => ({ ...r, when: (r.starts && r.starts > t.now ? "planned" : "current") as "planned" | "current" }));
        const none = `No ${args.include_planned ? "current or planned" : "current"} road obstruction within ${args.radius_m} m in the City's data.`;
        const payload: Out<"get_roadwork"> = {
          ...foundPart(loc.found),
          message: items.length ? null : none,
          ...base,
          results: items.slice(0, 100),
          total: items.length,
          truncated: capped || items.length > 100,
        };
        if (args.response_format === "json") return ok(JSON.stringify(payload), payload);
        if (!items.length) return ok(`${matchHeader(loc.found)}\n${none}${sourcesFooter(used)}`, payload);
        const day = (s: string | null) => (s ? s.slice(0, 10) : "?");
        const { text, shown } = fit(items.slice(0, 50), (xs) =>
          [
            `${matchHeader(loc.found)}\n**${items.length} road obstruction(s) within ${args.radius_m} m** (today ${t.today}):`,
            ...xs.map(
              (r) =>
                `- **${r.distance_m} m** · ${r.when === "planned" ? "planned" : "current"} · ${day(r.starts)} → ${day(r.ends)} · ${[r.type, r.obstruction].filter(Boolean).join(", ")}${r.circulation ? ` · traffic: ${r.circulation}` : ""}\n  ${r.location ?? "location not given"}${r.nature ? ` · ${r.nature}` : ""}${r.responsible ? ` · responsible: ${r.responsible}` : ""}${r.remark ? `\n  _${r.remark.slice(0, 300)}_` : ""}`,
            ),
          ].join("\n"),
        );
        const more = items.length - shown;
        return ok(
          `${text}${more > 0 ? `\n_(${more} more not shown: use a smaller radius or response_format=json.)_` : ""}\n_The City enters these mainly during the construction season; check signs on site._${sourcesFooter(used)}`,
          payload,
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_list_permits_near`,
    {
      title: `Building permits near a ${CITY_NAME} address`,
      description: [
        `Lists building permits and certificates issued near an address, nearest first then newest: type, issue date, building type, number of units, permit fee and contractor.`,
        `Use it for "what is being built or renovated near this address" questions. Results are paged with total, offset, next_offset and has_more.`,
        `Do not use it for roadwork (use ${TOOL_PREFIX}_get_roadwork), for the status of a permit application, or for zoning rules (use ${TOOL_PREFIX}_get_zoning).`,
        `The data starts in ${OPENDATA.permitsSince}, and some permits can't be placed on the map (see coverage). The fee is the permit fee, not the cost of the work. Owner data is never returned.`,
        `No permit nearby is a normal result with status "found" and an empty results list. ${ADDRESS_NULLS} ${OPEN_DATA_NOTE}`,
      ].join(" "),
      inputSchema: z.strictObject({
        address,
        radius_m: z.number().int().min(50).max(1000).default(200).describe("Search radius in metres (50 to 1000, default 200)"),
        since: dateStr.optional().describe(`Only permits issued on or after this day (YYYY-MM-DD). Default: 2 years ago; the data starts ${OPENDATA.permitsSince}`),
        limit: z.number().int().min(1).max(50).default(15).describe("Permits per page (1 to 50, default 15)"),
        offset: z.number().int().min(0).max(5000).default(0).describe("Permits to skip, from next_offset (0 to 5000)"),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_list_permits_near`],
      annotations: { ...READ_ONLY, title: "List permits near" },
    },
    async (args) => {
      try {
        const permitState = await od.state("permits");
        if (!permitState) return fail(NOT_LOADED.replace("address data", "building-permit data"));
        const loc = await locate(od, args.address);
        if ("error" in loc) return loc.error;
        const since = args.since ?? yearsAgo(2);
        const effectiveSince = since < OPENDATA.permitsSince ? OPENDATA.permitsSince : since;
        const placed = permitState.geocoded !== undefined && permitState.rows ? Math.round((100 * permitState.geocoded) / permitState.rows) : null;
        const coverage = placed !== null ? `${placed}% of the permits since ${OPENDATA.permitsSince} could be placed by address; the others can't be found by distance.` : null;
        const pSource = sourceJson("permits", permitState);
        const base = { radius_m: args.radius_m, since: effectiveSince, coverage, source: pSource, sources: [sourceJson("addresses", loc.addresses), pSource] };
        if ("miss" in loc) {
          const payload: Out<"list_permits_near"> = { ...missPart(loc.miss), ...base, results: [], total: 0, offset: args.offset, next_offset: null, has_more: false, truncated: false };
          return reply(args.response_format, payload, () => loc.miss.text);
        }
        const m = loc.found.match;
        const { rows, capped } = await od.permitsNear(permitState.version, [m.x, m.y], args.radius_m, effectiveSince);
        const page = rows.slice(args.offset, args.offset + args.limit);
        const nextOffset = args.offset + page.length < rows.length ? args.offset + page.length : null;
        const used = [loc.addresses, permitState];
        const none = `No building permit within ${args.radius_m} m issued since ${effectiveSince}${args.offset ? ` at offset ${args.offset}` : ""} in the City's data.`;
        const payload: Out<"list_permits_near"> = {
          ...foundPart(loc.found),
          message: page.length ? null : none,
          ...base,
          results: page.map(({ address: permit_address, ...p }) => ({ ...p, permit_address, fee_note: "COUT_PERMIS: the permit fee, not the cost of the work" })),
          total: rows.length,
          offset: args.offset,
          next_offset: nextOffset,
          has_more: nextOffset !== null,
          truncated: capped,
        };
        if (args.response_format === "json") return ok(JSON.stringify(payload), payload);
        if (!page.length) return ok(`${matchHeader(loc.found)}\n${none}${coverage ? `\n_${coverage}_` : ""}${sourcesFooter(used)}`, payload);
        const { text, shown } = fit(payload.results, (xs) =>
          [
            `${matchHeader(loc.found)}\n**${rows.length} permit(s) within ${args.radius_m} m since ${effectiveSince}**${since !== effectiveSince ? ` (data starts ${OPENDATA.permitsSince})` : ""}:`,
            ...xs.map(
              (p) =>
                `- **${p.distance_m} m** · ${p.issued ?? "?"} · ${p.type_descr ?? p.type ?? "permit"} · ${[p.building_type, p.category].filter(Boolean).join(", ")}\n  ${p.permit_address ?? ""}${p.units !== null ? ` · units: ${p.units}` : ""}${p.floors !== null ? ` · floors: ${p.floors}` : ""}${p.fee !== null ? ` · permit fee: ${money(p.fee)}` : ""}${p.contractor ? ` · contractor: ${p.contractor}` : ""}${p.permit_no ? ` · no. ${p.permit_no}` : ""}`,
            ),
            nextOffset !== null ? `\n_More: call again with offset=${args.offset + xs.length}._` : "",
          ].join("\n"),
        );
        return ok(
          `${shown < page.length ? `${text}\n_(${page.length - shown} more omitted for length; use offset=${args.offset + shown}.)_` : text}${coverage ? `\n_${coverage}_` : ""}${sourcesFooter(used)}`,
          payload,
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );
  registerNeighbourhoodGuide(server, env, od, address);
}

// ---------- neighbourhood guide ----------

/** Newcomer topics searched in the laval.ca index (French, as the pages are). */
export const GUIDE_TOPICS = ["nouveaux résidents", "collectes des matières résiduelles", "déneigement", "bibliothèques", "inscription aux activités", "permis animaux"] as const;

/** Things people expect in a neighbourhood guide that the City doesn't publish as open data. */
const NOT_AVAILABLE: { topic: string; note: string; link: (typeof GUIDE_TOPICS)[number] | null }[] = [
  { topic: "Collection day for this address", note: "The City's open data has no collection calendar by address.", link: "collectes des matières résiduelles" },
  { topic: "Snow-removal status", note: "Snow-removal operations in progress aren't in the City's open data.", link: "déneigement" },
  { topic: "Schools", note: "The City's open data has no list of schools. Sites of type École in this guide are school gyms and rooms the City books for activities.", link: null },
  { topic: "Bus stops", note: "Public transit stops aren't in the open data this service uses.", link: null },
  { topic: "Library hours", note: "Library opening hours aren't in the City's open data.", link: "bibliothèques" },
];

const GUIDE_ITEMS_JSON = 10;
const GUIDE_ITEMS_MARKDOWN = 5;
/** Window for the nearest cycling path when none is within the radius. */
const BIKE_WINDOW_M = 3000;
const NEWS_DAYS = 60;

type GuideOut = Out<"neighbourhood_guide">;
type GuideCandidate = GuideOut["candidates"][number];
type GuidePlaces = GuideOut["places"];
type NewcomerLink = { topic: string; doc: DocRow };
type PlacedSite = { site: SiteRow; distance: number | null };

function guidePlaces(rows: PlacedSite[], cats: CategoryId[], byDistance: boolean): GuidePlaces {
  const per = new Map<CategoryId, { site: SiteRow; distance: number | null; facilities: SiteFacility[] }[]>();
  for (const r of rows) {
    for (const [c, facilities] of siteCategories(r.site)) {
      if (cats.includes(c)) per.set(c, [...(per.get(c) ?? []), { ...r, facilities }]);
    }
  }
  const byName = (a: { site: SiteRow }, b: { site: SiteRow }) => a.site.name.localeCompare(b.site.name, "fr");
  return cats.map((c) => {
    const list = (per.get(c) ?? []).sort(byDistance ? (a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity) || byName(a, b) : byName);
    return {
      category: c,
      label: CATEGORY_LABELS[c],
      count: list.length,
      items: list.slice(0, GUIDE_ITEMS_JSON).map(({ site, distance, facilities }) => ({
        name: site.name,
        type: site.site_type,
        facilities: facilityLabels(facilities),
        address_label: siteAddressLabel(site),
        civic: site.civic,
        street: site.geo_street ?? site.street,
        phone: site.phone,
        distance_m: distance === null ? null : Math.round(distance),
        bookable: bookingNeeded(facilities),
        location_match: site.match,
      })),
    };
  });
}

function bikeSummary(rows: BikePathRow[], p: Pt, radius: number): NonNullable<GuideOut["bike_paths"]> {
  let nearest = Infinity;
  let total = 0;
  const byType = new Map<string, number>();
  for (const r of rows) {
    let g: Geometry;
    try {
      g = parseWkt(r.wkt);
    } catch {
      continue; // checked at import
    }
    nearest = Math.min(nearest, distanceToGeometry(p, g));
    const len = lengthWithinRadius(g, p, radius);
    if (len <= 0) continue;
    total += len;
    if (r.equipment) byType.set(r.equipment, (byType.get(r.equipment) ?? 0) + len);
  }
  return {
    nearest_distance_m: Number.isFinite(nearest) ? Math.round(nearest) : null,
    length_km_within_radius: Math.round(total / 100) / 10,
    types: [...byType].sort((a, b) => b[1] - a[1]).map(([t]) => t),
  };
}

/** Recent press releases and notices that mention one of the names (in the title, summary or a matched passage). */
async function cityNews(env: Env, names: string[]): Promise<DocRow[]> {
  if (!names.length) return [];
  try {
    const r = await hybridSearch(env, { query: names.join(" "), kinds: ["news_release", "public_notice"], since: daysAgo(NEWS_DAYS), limit: 15, offset: 0 });
    return r.hits
      .filter((h) => {
        const text = [h.doc.title, h.doc.summary ?? "", ...h.chunkIds.map((id) => r.texts.get(id) ?? "")].join("\n");
        return names.some((n) => mentions(text, n));
      })
      .map((h) => h.doc)
      .filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i)
      .sort((a, b) => (b.published_on ?? "").localeCompare(a.published_on ?? ""))
      .slice(0, 5);
  } catch (e) {
    logErrorName("guide news search failed", e);
    return [];
  }
}

/** One laval.ca page per newcomer topic: the first strong match among the top 3, else none. */
async function searchNewcomerLinks(env: Env): Promise<{ links: NewcomerLink[]; complete: boolean }> {
  let complete = true;
  const found = await Promise.all(
    GUIDE_TOPICS.map(async (topic) => {
      try {
        const r = await hybridSearch(env, { query: topic, kinds: ["page"], limit: 3, offset: 0 });
        if (r.degraded) complete = false; // keyword-only answer: don't keep it for a day
        const h = r.hits.find((x) => x.strength === "strong");
        return h ? ({ topic, doc: h.doc } as NewcomerLink) : null;
      } catch (e) {
        logErrorName("guide topic search failed", e);
        complete = false;
        return null;
      }
    }),
  );
  return { links: found.filter((x): x is NewcomerLink => !!x), complete };
}

type CachedLinks = { at: string; links: { topic: string; id: string }[] };

/**
 * The newcomer links, from the meta cache (GUIDE_LINKS_KEY) when it is under 24 hours old;
 * every crawl run that indexes or removes a document deletes it (src/crawler.ts). The cached
 * documents are re-read, so titles and URLs are current; if one is no longer indexed, the links
 * are searched again. A failed cache read or write never fails the call.
 */
async function newcomerLinks(env: Env, store: Store, now = Date.now()): Promise<NewcomerLink[]> {
  try {
    const c = await store.getJson<CachedLinks>(GUIDE_LINKS_KEY);
    const age = c ? now - Date.parse(c.at) : NaN;
    if (c && Array.isArray(c.links) && age >= 0 && age < GUIDE_LINKS_TTL_MS) {
      const docs = new Map((await store.docsByIds(c.links.map((l) => l.id))).map((d) => [d.id, d]));
      const links = c.links.map((l) => ({ topic: l.topic, doc: docs.get(l.id) })).filter((l): l is NewcomerLink => !!l.doc && l.doc.status === "indexed");
      if (links.length === c.links.length) return links;
    }
  } catch (e) {
    logErrorName("guide links cache read failed", e);
  }
  const r = await searchNewcomerLinks(env);
  if (r.complete) {
    try {
      await store.setJson(GUIDE_LINKS_KEY, { at: new Date(now).toISOString(), links: r.links.map((l) => ({ topic: l.topic, id: l.doc.id })) } satisfies CachedLinks);
    } catch (e) {
      logErrorName("guide links cache write failed", e);
    }
  }
  return r.links;
}

const notAvailable = (links: NewcomerLink[]): GuideOut["not_available"] =>
  NOT_AVAILABLE.map((n) => {
    const l = n.link ? links.find((x) => x.topic === n.link) : undefined;
    return { topic: n.topic, note: l ? `${n.note} See "${l.doc.title}" (${l.doc.url}), or call ${CITY_PHONE}.` : `${n.note} Call ${CITY_PHONE}.`, see_url: l ? l.doc.url : null };
  });

const inSector16 = (s: string | null) => s !== null && /^[1-6]$/.test(String(Number(s)));

function registerNeighbourhoodGuide(server: McpServer, env: Env, od: OdStore, address: z.ZodString) {
  const store = new Store(env.DB);
  server.registerTool(
    `${TOOL_PREFIX}_neighbourhood_guide`,
    {
      title: `${CITY_NAME} neighbourhood guide`,
      description: [
        `Builds a guide to a ${CITY_NAME} neighbourhood for newcomers and for residents who want to know their area better: parks, playgrounds, splash pads, pools, rinks and arenas, community centres, sports fields and skate parks, the city councillor, cycling and walking paths and roadwork near an address, recent City news about the area, and laval.ca pages on newcomer topics.`,
        `Give exactly one of address (places within radius_m, nearest first) or area: an ex-ville such as Chomedey, Sainte-Rose or Laval-des-Rapides (${CITY_NAME}'s former towns, its neighbourhoods today), an electoral district ("district 12" or its name) or a planning sector ("sector 3"), with places sorted by name. Area names may have typos or missing accents; notes say how the name was read. When a name is both an ex-ville and a district, the ex-ville is used and candidates lists the other meanings.`,
        `Do not use it for one detail: use ${TOOL_PREFIX}_get_councillor, ${TOOL_PREFIX}_get_roadwork or ${TOOL_PREFIX}_search_documents instead. Only ${CITY_NAME} is covered: another municipality gives status "not_found".`,
        `The leisure sites come from the City's "Sites de loisirs" open data, last updated in January 2021, so the list may be out of date: say so, and suggest checking with the City before going. Some sites have no address in that data and can't be placed. Collection days, snow-removal status, schools, bus stops and library hours aren't in the open data (see not_available).`,
        `A null field means unknown or not applicable. Ambiguous and not_found are normal results. ${OPEN_DATA_NOTE} newcomer_links and city_news come only from the laval.ca document index: cite their URLs and dates.`,
      ].join(" "),
      inputSchema: z.strictObject({
        address: address.optional().describe('A street address in Laval with a civic number, e.g. "1 place du Souvenir". Give this or area, not both'),
        area: z
          .string()
          .trim() // whitespace only is the same input error as an empty area
          .min(1)
          .max(100)
          .optional()
          .describe('An ex-ville (e.g. "Chomedey", "Sainte-Rose", "Laval-des-Rapides"), an electoral district ("district 12" or "Souvenir-Labelle") or a planning sector ("sector 3"). Give this or address, not both'),
        radius_m: z.number().int().min(100).max(5000).default(1500).describe("Search radius around the address in metres (100 to 5000, default 1500). Not used with area"),
        categories: z
          .array(z.enum(CATEGORY_IDS))
          .min(1)
          .max(CATEGORY_IDS.length)
          .optional()
          .describe(`Only these place categories (default: all): ${CATEGORY_IDS.join(", ")}`),
        response_format: format,
      }),
      outputSchema: OUTPUT_SCHEMAS[`${TOOL_PREFIX}_neighbourhood_guide`],
      annotations: { ...READ_ONLY, title: "Neighbourhood guide" },
    },
    async (args) => {
      try {
        if ((args.address === undefined) === (args.area === undefined)) return fail("Give exactly one of `address` or `area`, then call again.");
        const addresses = await od.state("addresses");
        if (!addresses) return fail(NOT_LOADED);
        const [districts, sectors, sites, bikes, roads, lastRun] = await Promise.all([
          od.state("districts"),
          od.state("sectors"),
          od.state("sites"),
          od.state("bike_paths"),
          od.state("roadwork"),
          store.getJson<{ at: string }>("last_run"),
        ]);
        const cats = args.categories?.length ? CATEGORY_IDS.filter((c) => args.categories!.includes(c)) : [...CATEGORY_IDS];
        const documentsSource = siteSource(lastRun);
        const used: [DatasetId, DatasetState][] = [["addresses", addresses]];
        const use = (ds: DatasetId, s: DatasetState | null) => {
          if (s && !used.some(([d]) => d === ds)) used.push([ds, s]);
        };
        use("sites", sites);
        const sourcesOf = () => used.map(([d, s]) => sourceJson(d, s));
        const mainSource = () => (sites ? sourceJson("sites", sites) : sourceJson("addresses", addresses));
        const footer = () => sourcesFooter(used.map(([, s]) => s));

        const miss = (status: "ambiguous" | "not_found", message: string, text: string, extra: { candidates?: GuideCandidate[]; suggestions?: string[]; notes?: string[] }) => {
          const payload: GuideOut = {
            status,
            message,
            place: null,
            match: null,
            notes: extra.notes ?? [],
            candidates: extra.candidates ?? [],
            suggestions: extra.suggestions ?? [],
            radius_m: args.radius_m,
            representation: null,
            places: [],
            bike_paths: null,
            roadwork: null,
            city_news: [],
            newcomer_links: [],
            not_available: notAvailable([]),
            data_notes: [],
            documents_source: documentsSource,
            source: mainSource(),
            sources: sourcesOf(),
          };
          return reply(args.response_format, payload, () => `${text}${footer()}`);
        };

        let place: NonNullable<GuideOut["place"]>;
        let match: GuideOut["match"] = null;
        let notes: string[] = [];
        let candidates: GuideCandidate[] = [];
        let message: string | null = null;
        let representation: GuideOut["representation"] = null;
        let bike: GuideOut["bike_paths"] = null;
        let roadwork: GuideOut["roadwork"] = null;
        let header: string;
        let newsNames: string[];
        let select: (s: SiteRow) => PlacedSite | null;
        const districtJson = (h: PolygonHit) => ({ number: h.attrs.number ?? h.id, name: h.attrs.name ?? "" });
        const repOf = (h: PolygonHit) => ({ district: districtJson(h), councillor: h.attrs.councillor || null, phone: h.attrs.phone || null, email: h.attrs.email || null });

        if (args.address !== undefined) {
          // ---------- address mode ----------
          const loc = await locate(od, args.address);
          if ("error" in loc) return loc.error;
          if ("miss" in loc) {
            return miss(loc.miss.status, loc.miss.message, loc.miss.text.replace(sourcesFooter([addresses]), ""), {
              candidates: loc.miss.candidates.map((r) => ({ kind: "address" as const, label: addressLabel(r), input: addressLabel(r) })),
              suggestions: loc.miss.suggestions,
              notes: loc.miss.notes,
            });
          }
          const f = loc.found;
          const m = f.match;
          const p: Pt = [m.x, m.y];
          const [district, sector] = await Promise.all([layerAt(od, "districts", m), layerAt(od, "sectors", m)]);
          use("districts", district.state);
          use("sectors", sector.state);
          match = f.quality;
          notes = f.notes;
          representation = district.hit ? repOf(district.hit) : null;
          place = {
            kind: "address",
            label: addressLabel(m),
            address: addrJson(m),
            ex_ville: m.ex_ville,
            district: district.hit ? districtJson(district.hit) : null,
            planning_sector: sector.hit ? { number: sector.hit.attrs.number ?? sector.hit.id, name: sector.hit.attrs.name ?? "" } : null,
            name_match: null,
          };
          header = matchHeader(f);
          // The ex-ville, and the district's name when it is another name (Souvenir-Labelle in Chomedey).
          newsNames = [m.ex_ville, district.hit?.attrs.name ?? ""].filter((n, i, all) => n && all.findIndex((x) => placeKey(x) === placeKey(n)) === i);
          select = (s) => {
            if (s.x === null || s.y === null) return null;
            const d = Math.hypot(s.x - p[0], s.y - p[1]);
            return d <= args.radius_m ? { site: s, distance: d } : null;
          };
          if (bikes) {
            use("bike_paths", bikes);
            const { rows } = await od.bikePathsNear(bikes.version, p, Math.max(args.radius_m, BIKE_WINDOW_M));
            bike = bikeSummary(rows, p, args.radius_m);
          }
          if (roads) {
            use("roadwork", roads);
            const { rows } = await od.roadworkNear(roads.version, p, args.radius_m, { ...lavalNow(), includePlanned: true });
            const ends = rows.map((r) => r.ends?.slice(0, 10)).filter((d): d is string => !!d).sort();
            roadwork = { count_within_radius: rows.length, next_ending: ends[0] ?? null };
          }
        } else {
          // ---------- area mode ----------
          const area = args.area!;
          const [dList, sList] = await Promise.all([
            districts ? od.polygonList("district", districts.version) : Promise.resolve([] as PolygonHit[]),
            sectors ? od.polygonList("sector", sectors.version) : Promise.resolve([] as PolygonHit[]),
          ]);
          use("districts", districts);
          use("sectors", sectors);
          const exVilles = addresses.ex_villes ?? [];
          const named = (xs: PolygonHit[]) => xs.map((x) => ({ number: x.attrs.number ?? x.id, name: x.attrs.name ?? "" }));
          const am = matchArea(area, exVilles, named(dList), named(sList));
          const toCandidate = (a: AreaOption): GuideCandidate => ({ kind: a.kind, label: areaLabel(a), input: areaInput(a) });
          if (am.status === "not_found") {
            const msg =
              am.reason === "other_municipality"
                ? `${am.name} isn't covered: this guide covers the City of ${CITY_NAME} only. Give a ${CITY_NAME} ex-ville (such as Chomedey or Sainte-Rose), an electoral district, a planning sector or a ${CITY_NAME} street address.`
                : am.reason === "whole_city"
                  ? `Give a part of ${CITY_NAME}: an ex-ville such as Chomedey or Sainte-Rose, an electoral district ("district 12"), a planning sector ("sector 3") or a street address.`
                  : `No ex-ville, electoral district or planning sector of ${CITY_NAME} matches "${area}". Try one of the ex-villes in suggestions, "district 12", "sector 3" or a street address.`;
            return miss("not_found", msg, `${msg}${am.suggestions.length ? `\n${am.suggestions.map((x) => `- ${x}`).join("\n")}` : ""}`, { suggestions: am.suggestions });
          }
          if (am.status === "ambiguous") {
            const cs = am.candidates.map(toCandidate);
            const msg = `"${area}" matches several places. Ask the user which one, then call again with that area.`;
            return miss("ambiguous", msg, `${msg}\n${cs.map((c) => `- ${c.label} (area "${c.input}")`).join("\n")}`, { candidates: cs, notes: am.notes });
          }
          const a = am.area;
          notes = am.notes;
          candidates = am.also.map(toCandidate);
          const parts = [
            !am.exact ? `Read "${area}" as ${areaLabel(a)}.` : "",
            am.also.length ? `${a.name} is also the name of ${am.also.map(areaLabel).join(" and ")}: call again with ${am.also.map((x) => `area "${areaInput(x)}"`).join(" or ")} for that.` : "",
          ].filter(Boolean);
          message = parts.length ? parts.join(" ") : null;
          header = `**${areaLabel(a)}**${am.exact ? "" : ` (read from "${area}")`}`;
          let district: PolygonHit | null = null;
          let sector: PolygonHit | null = null;
          if (a.kind === "ex_ville") {
            sector = sList.find((s) => sectorExVilles(s.attrs.name ?? "", [a.name]).length > 0) ?? null;
            newsNames = [a.name];
            select = (s) => (s.ex_ville === a.name ? { site: s, distance: null } : null);
          } else if (a.kind === "district") {
            const poly = districts ? await od.polygonById("district", districts.version, dList.find((d) => String(Number(d.id) || d.id) === a.id)?.id ?? a.id) : null;
            district = poly;
            representation = poly ? repOf(poly) : null;
            let geom: Geometry | null = null;
            try {
              geom = poly ? parseWkt(poly.wkt) : null;
            } catch {
              geom = null;
            }
            newsNames = [a.name];
            select = (s) => (geom && s.x !== null && s.y !== null && pointInGeometry([s.x, s.y], geom) ? { site: s, distance: null } : null);
          } else {
            const poly = sectors ? await od.polygonById("sector", sectors.version, sList.find((d) => String(Number(d.id) || d.id) === a.id)?.id ?? a.id) : null;
            sector = poly;
            let geom: Geometry | null = null;
            try {
              geom = poly ? parseWkt(poly.wkt) : null;
            } catch {
              geom = null;
            }
            const own = sectorExVilles(a.name, exVilles);
            newsNames = own.length ? own : [a.name];
            select = (s) => {
              if (inSector16(s.sector_no)) return String(Number(s.sector_no)) === a.id ? { site: s, distance: null } : null;
              // Regional sites and the Centre de la nature: placed by their address.
              return geom && s.x !== null && s.y !== null && pointInGeometry([s.x, s.y], geom) ? { site: s, distance: null } : null;
            };
          }
          place = {
            kind: a.kind,
            label: areaLabel(a),
            address: null,
            ex_ville: a.kind === "ex_ville" ? a.name : null,
            district: district ? districtJson(district) : null,
            planning_sector: sector ? { number: sector.attrs.number ?? sector.id, name: sector.attrs.name ?? "" } : null,
            name_match: am.exact ? "exact" : "approximate",
          };
        }

        const siteRows = sites ? await od.sitesAll(sites.version) : [];
        const chosen = siteRows.map(select).filter((x): x is PlacedSite => !!x);
        const places = guidePlaces(chosen, cats, args.address !== undefined);
        const [news, links] = await Promise.all([cityNews(env, newsNames), newcomerLinks(env, store)]);

        const dataNotes: string[] = [];
        if (sites) {
          dataNotes.push(`The leisure-site list (${sites.title}) is dated ${sites.data_date ?? "unknown"}, so it may be out of date. Check with the City before going.`);
          const unplaced = sites.placement?.not_placed ?? 0;
          if (unplaced && place.kind !== "sector") dataNotes.push(`${unplaced} of the ${sites.rows} leisure sites have no usable address in that data, so they can't be placed and aren't listed here.`);
          if (place.kind === "sector") dataNotes.push("Sites are listed by the planning sector given in the leisure-site data.");
          dataNotes.push("Phone numbers are the leisure office numbers listed for each sector.");
        } else {
          dataNotes.push("The leisure-site data isn't loaded into this service yet, so no places are listed.");
        }
        if (args.address === undefined) dataNotes.push("Cycling paths and roadwork are only given for a street address.");

        const payload: GuideOut = {
          status: "found",
          message,
          place,
          match,
          notes,
          candidates,
          suggestions: [],
          radius_m: args.radius_m,
          representation,
          places,
          bike_paths: bike,
          roadwork,
          city_news: news.map(docJson),
          newcomer_links: links.map((l) => ({ topic: l.topic, id: l.doc.id, title: l.doc.title, url: l.doc.url, date: l.doc.published_on || null })),
          not_available: notAvailable(links),
          data_notes: dataNotes,
          documents_source: documentsSource,
          source: mainSource(),
          sources: sourcesOf(),
        };
        const docLinks = [...news, ...links.map((l) => l.doc)].filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i).map(linkTo);

        const markdown = () => {
          const out: string[] = [`## Neighbourhood guide: ${place.label}`, header];
          if (message) out.push(`_${message}_`);
          if (place.kind === "address") {
            out.push(`- Ex-ville: ${place.ex_ville}`);
            if (place.planning_sector) out.push(`- Planning sector: ${place.planning_sector.number} ${place.planning_sector.name}`);
          } else if (place.planning_sector && place.kind === "ex_ville") out.push(`- Planning sector: ${place.planning_sector.number} ${place.planning_sector.name}`);
          if (representation) {
            out.push(
              `- Electoral district ${representation.district.number} ${representation.district.name}, councillor ${representation.councillor ?? "not given"}${representation.phone ? `, ${representation.phone}` : ""}${representation.email ? `, ${representation.email}` : ""}`,
            );
          } else if (place.kind === "ex_ville" || place.kind === "sector") {
            out.push(`- Councillor: depends on the street address. Give one to ${TOOL_PREFIX}_get_councillor.`);
          }
          out.push(args.address !== undefined ? `\n### Places within ${args.radius_m} m` : `\n### Places in ${place.label}`);
          const empty: string[] = [];
          for (const g of places) {
            if (!g.count) {
              empty.push(g.label.toLowerCase());
              continue;
            }
            out.push(`**${g.label} (${g.count})**`);
            for (const i of g.items.slice(0, GUIDE_ITEMS_MARKDOWN)) {
              const bits = [
                i.distance_m !== null ? `${i.distance_m} m` : null,
                i.address_label,
                i.facilities.length ? i.facilities.join(", ") : null,
                i.bookable === false ? "some facilities usable without booking" : i.bookable === true ? "booking needed" : null,
                i.type === "École" ? "school facility booked through the City" : null,
              ].filter(Boolean);
              out.push(`- ${i.name}${bits.length ? ` · ${bits.join(" · ")}` : ""}`);
            }
            if (g.count > GUIDE_ITEMS_MARKDOWN) out.push(`- _${g.count - GUIDE_ITEMS_MARKDOWN} more (up to ${GUIDE_ITEMS_JSON} with response_format=json)._`);
          }
          if (empty.length) out.push(`None listed: ${empty.join(", ")}.`);
          if (bike) {
            out.push(
              `\n### Cycling and walking paths\n- ${bike.nearest_distance_m !== null ? `Nearest: ${bike.nearest_distance_m} m` : `None within ${Math.max(args.radius_m, BIKE_WINDOW_M)} m`}; ${bike.length_km_within_radius} km within ${args.radius_m} m${bike.types.length ? ` (${bike.types.join(", ")})` : ""}`,
            );
          }
          if (roadwork) {
            out.push(
              `\n### Roadwork\n- ${roadwork.count_within_radius} current or planned obstruction(s) within ${args.radius_m} m${roadwork.next_ending ? `; the next one ends ${roadwork.next_ending}` : ""}. Details: ${TOOL_PREFIX}_get_roadwork.`,
            );
          }
          out.push(`\n### City news mentioning ${newsNames.join(", ") || place.label} (last ${NEWS_DAYS} days)`);
          out.push(news.length ? news.map((d) => `- ${dateLabel(d)} · ${KIND_LABELS[d.kind].en} · ${d.title}\n  ${d.url}`).join("\n") : "- None found in the index.");
          out.push("\n### laval.ca pages for newcomers");
          out.push(links.length ? links.map((l) => `- ${l.topic}: ${l.doc.title} · ${dateLabel(l.doc)}\n  ${l.doc.url}`).join("\n") : "- None found in the index.");
          out.push("\n### Not in the open data");
          for (const n of payload.not_available) out.push(`- ${n.topic}: ${n.note}`);
          out.push("");
          for (const n of dataNotes) out.push(`_${n}_`);
          return `${out.join("\n")}${footer()}\n_Documents: ${SITE_ORIGIN} index, refreshed ${lastRun?.at ?? "never"}._`;
        };
        return reply(args.response_format, payload, markdown, docLinks);
      } catch (e) {
        return unexpected(e);
      }
    },
  );
}

// ---------- resources (application-controlled) ----------

/** Reads a document for the resource template and the explain prompt; unknown → -32602 (resources spec). */
async function readDocument(store: Store, uri: string, id: string) {
  if (!DOC_ID.test(id)) throw new ResourceNotFoundError(uri);
  const doc = await store.getDoc(id);
  if (!doc) throw new ResourceNotFoundError(uri);
  const text = doc.status === "indexed" ? documentMarkdown(doc, (await store.getText(doc.id)) ?? "") : `# ${doc.title}\n\n${notIndexed(doc)}`;
  return { doc, text };
}

function registerResources(server: McpServer, store: Store) {
  const kinds = Object.entries(KIND_LABELS)
    .map(([k, l]) => `- \`${k}\`: ${l.en} / ${l.fr}`)
    .join("\n");

  server.registerResource(
    "about",
    "laval://about",
    {
      title: `About this ${CITY_NAME} service`,
      description: "What is covered, how fresh the index is, and how to reach the City.",
      mimeType: MARKDOWN,
      annotations: { audience: ["user", "assistant"], priority: 0.6 },
      cacheHint: { ttlMs: 15 * 60_000 },
    },
    (uri) => guard("resource error", async () => {
      const counts = await store.counts();
      const lastRun = await store.getJson<{ at: string }>("last_run");
      const text = `# ${CITY_NAME} public documents (unofficial)

Searchable copy of documents published on ${SITE_ORIGIN}. Not affiliated with the City of ${CITY_NAME}. Not legal advice.

- Indexed documents: ${counts.indexed ?? 0}${counts.pending ? ` (${counts.pending} still being indexed)` : ""}
- Index last refreshed: ${lastRun?.at ?? "never"} (UTC)
- Documents are mostly in French.

## Document types
${kinds}

## Contact the City
${CITY_PHONE} · ${CITY_CONTACT_URL} · Emergencies: 9-1-1

## How to use
${INSTRUCTIONS}`;
      return { contents: [{ uri: uri.href, mimeType: MARKDOWN, text }] };
    }),
  );

  server.registerResource(
    "recent-updates",
    "laval://updates/recent",
    {
      title: `${CITY_NAME}: last 30 days`,
      description: "Press releases, public notices and council documents from the last 30 days, newest first.",
      mimeType: MARKDOWN,
      annotations: { audience: ["user", "assistant"], priority: 0.8 },
      cacheHint: { ttlMs: 15 * 60_000 },
    },
    (uri) => guard("resource error", async () => {
      const u = await loadUpdates(store, { since: daysAgo(30), kinds: DEFAULT_UPDATE_KINDS, include_updated: true, limit: 50, offset: 0 });
      return { contents: [{ uri: uri.href, mimeType: MARKDOWN, text: updatesMarkdown(u).text }] };
    }),
  );

  server.registerResource(
    "document",
    new ResourceTemplate("laval://document/{id}", {
      list: undefined, // ~8k documents: reachable by id, search and resource links, not listed
      complete: { id: (value) => guard("completion error", () => store.idsByPrefix(value), []) },
    }),
    {
      title: `${CITY_NAME} document`,
      description: "One indexed document as markdown (title, type, date, official URL, full text). The id comes from search results.",
      mimeType: MARKDOWN,
      cacheHint: { ttlMs: HOUR },
    },
    (uri, vars) => guard("resource error", async () => {
      const id = String(Array.isArray(vars.id) ? vars.id[0] : vars.id ?? "");
      const { text } = await readDocument(store, uri.href, id);
      return { contents: [{ uri: uri.href, mimeType: MARKDOWN, text }] };
    }),
  );
}

// ---------- prompts (user-controlled) ----------

const user = (text: string) => ({ role: "user" as const, content: { type: "text" as const, text } });
const optDate = dateStr.optional().describe("YYYY-MM-DD (optional)");

function registerPrompts(server: McpServer, store: Store) {
  const S = `${TOOL_PREFIX}_search_documents`;
  const L = `${TOOL_PREFIX}_list_updates`;
  const G = `${TOOL_PREFIX}_get_document`;
  const cite = "Cite each fact with its official laval.ca URL and give each document's date.";

  server.registerPrompt(
    `${TOOL_PREFIX}_whats_new`,
    {
      title: `What's new in ${CITY_NAME}`,
      description: "Summary of recent news, public notices and council documents.",
      argsSchema: z.object({ since: optDate, topic: z.string().max(200).optional().describe("Optional subject to focus on") }),
    },
    ({ since, topic }) => ({
      messages: [
        user(
          `What's new from the City of ${CITY_NAME}${since ? ` since ${since}` : " in the last 30 days"}${topic ? `, about "${topic}"` : ""}? ` +
            `Use ${L}${since ? ` with since=${since}` : ""}${topic ? ` and ${S} for "${topic}"` : ""}, then summarise the most important items in a few bullets. ${cite}`,
        ),
      ],
    }),
  );

  server.registerPrompt(
    `${TOOL_PREFIX}_find_bylaw`,
    {
      title: `Find a ${CITY_NAME} by-law`,
      description: "Find and explain the by-law(s) on a subject.",
      argsSchema: z.object({ subject: z.string().min(2).max(200).describe("e.g. snow removal, pools, noise, parking") }),
    },
    ({ subject }) => ({
      messages: [
        user(
          `Which ${CITY_NAME} by-law(s) cover "${subject}"? Use ${S} with kinds=["by_law"] (try French terms too), read the most relevant one with ${G}, ` +
            `and explain the rules in plain language, quoting the relevant article. ${cite} Remind me this is not legal advice.`,
        ),
      ],
    }),
  );

  server.registerPrompt(
    `${TOOL_PREFIX}_council_decisions`,
    {
      title: `${CITY_NAME} council decisions`,
      description: "What the city council or executive committee decided, optionally on a subject or since a date.",
      argsSchema: z.object({ subject: z.string().max(200).optional().describe("Optional subject"), since: optDate }),
    },
    ({ subject, since }) => ({
      messages: [
        user(
          `What did the ${CITY_NAME} city council or executive committee decide${subject ? ` about "${subject}"` : ""}${since ? ` since ${since}` : " recently"}? ` +
            `Use ${subject ? `${S} with kinds=["council_document"]` : `${L} with kinds=["council_document"]`}${since ? ` and since=${since}` : ""}, read the relevant documents with ${G}, ` +
            `and list each decision with its meeting date. ${cite}`,
        ),
      ],
    }),
  );

  server.registerPrompt(
    `${TOOL_PREFIX}_newcomer_guide`,
    {
      title: `Welcome guide to a ${CITY_NAME} neighbourhood`,
      description: "A friendly guide to a neighbourhood for newcomers, from a street address or an area (ex-ville, district or sector).",
      argsSchema: z.object({
        address_or_area: z
          .string()
          .min(2)
          .max(300)
          .describe('A Laval street address ("1 place du Souvenir") or an area ("Chomedey", "Sainte-Rose", "district 12", "sector 3")'),
      }),
    },
    ({ address_or_area }) => ({
      messages: [
        user(
          `I'm new to ${CITY_NAME}, or want to get more out of my neighbourhood: "${address_or_area}". ` +
            `Call ${TOOL_PREFIX}_neighbourhood_guide with address="${address_or_area}" if this is a street address with a civic number, otherwise with area="${address_or_area}". ` +
            `If several places match, ask me which one. Then write a friendly welcome guide: my councillor, parks and playgrounds, pools, rinks and other leisure places nearby, cycling paths, recent City news, and the laval.ca pages for newcomers. ` +
            `Cite the sources and their data dates, and say that the leisure-site list is from 2021 and may be out of date. Say what the guide can't tell me (not_available). Use only the URLs the tool returns. ` +
            `Finish with the City's number, ${CITY_PHONE}, and 9-1-1 for emergencies.`,
        ),
      ],
    }),
  );

  server.registerPrompt(
    `${TOOL_PREFIX}_explain_document`,
    {
      title: `Explain a ${CITY_NAME} document`,
      description: "Plain-language explanation of one document; the document is attached to the prompt.",
      argsSchema: z.object({
        id_or_url: completable(z.string().min(4).max(2000).describe("Document id or laval.ca URL (from search results)"), (value) =>
          guard(
            "completion error",
            async () => {
              const hex = /^[0-9a-f]+$/i.test(value);
              if (hex && value.length === 16) {
                const exact = await store.idsByPrefix(value);
                if (exact.length) return exact;
              }
              const urls = await store.urlsMatching(value);
              const ids = hex ? await store.idsByPrefix(value) : [];
              return [...new Set([...urls, ...ids])].slice(0, 20);
            },
            [] as string[],
          ),
        ),
      }),
    },
    ({ id_or_url }) => guard("prompt error", async () => {
      const found = await store.getDoc(id_or_url.trim());
      if (!found) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No indexed document with id or URL "${id_or_url}". Search for it first.`);
      const uri = docUri(found.id);
      const { text } = await readDocument(store, uri, found.id);
      const lastModified = lastModifiedOf(found);
      return {
        description: found.title,
        messages: [
          { role: "user" as const, content: { type: "resource" as const, resource: { uri, mimeType: MARKDOWN, text }, ...(lastModified ? { annotations: { lastModified } } : {}) } },
          user(`Explain this ${CITY_NAME} document in plain language: what it is, what it decides or announces, who it affects, and any dates, amounts or deadlines. ${cite} If it is long, use ${G} with id ${found.id} to read further.`),
        ],
      };
    }),
  );
}
