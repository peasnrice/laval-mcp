import { McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate, completable } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { CITY_CONTACT_URL, CITY_NAME, CITY_PHONE, KINDS, KIND_LABELS, SITE_ORIGIN, TOOL_PREFIX, type Kind } from "./config";
import { logErrorName, type Env } from "./env";
import { hybridSearch } from "./search";
import { Store, type DocRow } from "./store";
import { cutAtParagraph, snippet } from "./text";

export const CHARACTER_LIMIT = 25_000;

export const INSTRUCTIONS = `Unofficial assistant for information published by the City of ${CITY_NAME} (Québec) on ${SITE_ORIGIN}. Not affiliated with the City.
- Reply in the user's language; the source documents are mostly in French — translate as needed.
- Cite every factual claim with the official URL returned by the tools. Never invent or guess URLs.
- Use ${TOOL_PREFIX}_search_documents for questions, ${TOOL_PREFIX}_list_updates for "what's new / recent notices", and ${TOOL_PREFIX}_get_document to read a document before stating dates, amounts, deadlines or schedules.
- Each document can also be read as the resource laval://document/{id} (same id as in tool results).
- Always say how recent a document is (its date). Older documents may be out of date.
- This is not legal advice. For anything official or binding, tell people to check with the City: ${CITY_PHONE}, ${CITY_CONTACT_URL}. Emergencies: 9-1-1.`;

const kindEnum = z.enum(KINDS as [Kind, ...Kind[]]);
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const format = z.enum(["markdown", "json"]).default("markdown").describe("markdown (default, compact) or json");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function dateLabel(d: DocRow): string {
  if (!d.published_on) return "date unknown";
  if (d.date_precision === "month") {
    return new Date(`${d.published_on}T12:00:00Z`).toLocaleDateString("en-CA", { month: "long", year: "numeric", timeZone: "UTC" });
  }
  if (d.date_precision === "year") return d.published_on.slice(0, 4);
  return d.published_on;
}

function docJson(d: DocRow) {
  return {
    id: d.id,
    title: d.title,
    kind: d.kind,
    kind_label: KIND_LABELS[d.kind]?.en ?? d.kind,
    date: d.published_on,
    date_precision: d.date_precision,
    url: d.url,
    other_language_url: d.alt_url,
    category: d.category,
    language: d.lang,
  };
}

/** Shrink the number of items until the rendering fits — never cut text mid-item. */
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
  empty: "has no extractable text (probably a scanned PDF)",
  error: "could not be retrieved",
  too_large: "is too large to index",
};
const notIndexed = (d: DocRow) => `This document ${NOT_INDEXED[d.status] ?? `is ${d.status}`}. Original link: ${d.url}`;

type Link = { type: "resource_link"; uri: string; name: string; title: string; mimeType: string };
const linkTo = (d: DocRow): Link => ({ type: "resource_link", uri: docUri(d.id), name: d.id, title: d.title, mimeType: MARKDOWN });

const ok = (text: string, structured?: Record<string, unknown>, links: Link[] = []) => ({
  content: [{ type: "text" as const, text }, ...links],
  ...(structured ? { structuredContent: structured } : {}),
});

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
      ...xs.map((d) => `- ${dateLabel(d)} · ${KIND_LABELS[d.kind].en} · **${d.title}**${d.summary ? ` — ${d.summary.slice(0, 300)}` : ""}\n  ${d.url} · id \`${d.id}\``),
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
      description: `Search everything indexed from ${SITE_ORIGIN}: press releases, public notices (avis publics), by-laws, council and executive-committee documents, service pages and their PDFs. Any language. Returns the best documents with snippets and official URLs to cite.`,
      inputSchema: z.strictObject({
        query: z.string().min(2).max(500).describe("What the user wants to know, in any language"),
        kinds: z.array(kindEnum).max(6).optional().describe("Restrict to these document types"),
        since: dateStr.optional().describe("Only documents dated on/after this day"),
        limit: z.number().int().min(1).max(15).default(6),
        offset: z.number().int().min(0).max(60).default(0),
        detail: z.enum(["concise", "detailed"]).default("concise").describe("detailed = two snippets per result"),
        response_format: format,
      }),
      annotations: { ...READ_ONLY, title: "Search documents" },
    },
    async (args) => {
      try {
        const r = await hybridSearch(env, args);
        const chunkIds = r.hits.flatMap((h) => h.chunkIds.slice(0, args.detail === "detailed" ? 2 : 1));
        const texts = await store.chunkTexts(chunkIds);
        const links = r.hits.map((h) => linkTo(h.doc));
        const items = r.hits.map((h) => ({
          ...docJson(h.doc),
          snippets: h.chunkIds
            .slice(0, args.detail === "detailed" ? 2 : 1)
            .map((id) => texts.get(id))
            .filter((t): t is string => !!t)
            .map((t) => snippet(t, args.query, args.detail === "detailed" ? 400 : 280)),
        }));
        const nextOffset = args.offset + items.length < r.total ? args.offset + items.length : null;
        if (!items.length) {
          return ok(
            `No indexed ${CITY_NAME} document matches "${args.query}"${args.kinds ? ` among ${args.kinds.join(", ")}` : ""}${args.since ? ` since ${args.since}` : ""}. Try other words (French terms often work best), remove filters, or use ${TOOL_PREFIX}_list_updates for recent items. The City: ${CITY_PHONE}.`,
          );
        }
        if (args.response_format === "json") {
          const payload = { results: items, total: r.total, has_more: nextOffset !== null, next_offset: nextOffset, degraded: r.degraded, sources: items.map((i) => i.url) };
          return ok(JSON.stringify(payload), payload, links);
        }
        const { text, shown } = fit(items, (xs) =>
          [
            r.degraded ? "_Semantic search is unavailable right now: keyword matches only._\n" : "",
            ...xs.map(
              (i, n) =>
                `### ${args.offset + n + 1}. ${i.title}\n${i.kind_label} · ${i.date ? dateLabel(r.hits[n].doc) : "date unknown"} · id \`${i.id}\`\n${i.url}\n${i.snippets.map((s) => `> ${s}`).join("\n>\n")}`,
            ),
            nextOffset !== null ? `\n_More results: call again with offset=${args.offset + xs.length}._` : "",
          ].join("\n\n"),
        );
        return ok(shown < items.length ? `${text}\n\n_(${items.length - shown} more omitted for length; use offset=${args.offset + shown}.)_` : text, undefined, links.slice(0, shown));
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_list_updates`,
    {
      title: `What's new in ${CITY_NAME}`,
      description: `Newest ${CITY_NAME} documents, newest first: press releases, public notices and council documents by default. Also lists documents whose content was updated. Only covers what has been indexed (refreshed once a day).`,
      inputSchema: z.strictObject({
        since: dateStr.optional().describe("Default: 30 days ago"),
        kinds: z.array(kindEnum).max(6).optional().describe("Default: news_release, public_notice, council_document"),
        include_updated: z.boolean().default(true).describe("Also list documents whose content changed since `since`"),
        limit: z.number().int().min(1).max(50).default(15),
        offset: z.number().int().min(0).max(500).default(0),
        response_format: format,
      }),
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
        if (args.response_format === "json") {
          const payload = {
            since: u.since,
            total: u.total,
            results: u.rows.map(docJson),
            updated: u.updated.map((x) => ({ id: x.doc_id, title: x.title, kind: x.kind, url: x.url, updated_at: x.at })),
            has_more: u.nextOffset !== null,
            next_offset: u.nextOffset,
            index_refreshed_at: u.lastRun?.at ?? null,
            sources: u.rows.map((r) => r.url),
          };
          return ok(JSON.stringify(payload), payload, links);
        }
        const { text, shown } = updatesMarkdown(u);
        return ok(text, undefined, links.slice(0, shown));
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  server.registerTool(
    `${TOOL_PREFIX}_get_document`,
    {
      title: `Read a ${CITY_NAME} document`,
      description: `Full extracted text of one document (by id or URL from the other tools), in parts. Read it before stating dates, amounts, deadlines or schedules.`,
      inputSchema: z.strictObject({
        id_or_url: z.string().min(4).max(2000),
        offset: z.number().int().min(0).default(0).describe("Character offset, from next_offset"),
        max_chars: z.number().int().min(1000).max(20000).default(8000),
        response_format: format,
      }),
      annotations: { ...READ_ONLY, title: "Get document" },
    },
    async (args) => {
      try {
        const doc = await store.getDoc(args.id_or_url.trim());
        if (!doc) return fail(`No indexed document with id or URL "${args.id_or_url}". Use ${TOOL_PREFIX}_search_documents to find it first.`);
        if (doc.status !== "indexed") return fail(notIndexed(doc));
        const text = (await store.getText(doc.id)) ?? "";
        const { part, next } = cutAtParagraph(text, args.offset, args.max_chars);
        if (args.response_format === "json") {
          const payload = { ...docJson(doc), offset: args.offset, next_offset: next, total_chars: text.length, text: part };
          return ok(JSON.stringify(payload), payload);
        }
        return ok(
          `# ${doc.title}\n${KIND_LABELS[doc.kind].en} · ${dateLabel(doc)} · ${doc.url}\n_Characters ${args.offset}–${args.offset + part.length} of ${text.length}._\n\n${part}${next !== null ? `\n\n_Continued: call again with offset=${next}._` : ""}`,
        );
      } catch (e) {
        return unexpected(e);
      }
    },
  );

  registerResources(server, store);
  registerPrompts(server, store);
  return server;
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
      return {
        description: found.title,
        messages: [
          { role: "user" as const, content: { type: "resource" as const, resource: { uri, mimeType: MARKDOWN, text } } },
          user(`Explain this ${CITY_NAME} document in plain language: what it is, what it decides or announces, who it affects, and any dates, amounts or deadlines. ${cite} If it is long, use ${G} with id ${found.id} to read further.`),
        ],
      };
    }),
  );
}
