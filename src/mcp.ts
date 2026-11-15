import { McpServer } from "@modelcontextprotocol/server";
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

const ok = (text: string, structured?: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text }],
  ...(structured ? { structuredContent: structured } : {}),
});
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

function unexpected(e: unknown) {
  logErrorName("tool error", e);
  return fail(`The ${CITY_NAME} information service is temporarily unavailable. Please try again later, or contact the City directly: ${CITY_PHONE} / ${SITE_ORIGIN}.`);
}

export function buildServer(env: Env, origin: string): McpServer {
  const server = new McpServer(
    {
      name: `${TOOL_PREFIX}-mcp`,
      title: `${CITY_NAME} (unofficial)`,
      version: "0.1.0",
      websiteUrl: origin,
      icons: [{ src: `${origin}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }],
    },
    { instructions: INSTRUCTIONS },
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
          return ok(JSON.stringify(payload), payload);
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
        return ok(shown < items.length ? `${text}\n\n_(${items.length - shown} more omitted for length; use offset=${args.offset + shown}.)_` : text);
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
        const since = args.since ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
        const kinds = args.kinds ?? (["news_release", "public_notice", "council_document"] as Kind[]);
        const { rows, total } = await store.listUpdates({ since, kinds, limit: args.limit, offset: args.offset });
        const updated =
          args.include_updated && args.offset === 0
            ? (await store.recentChanges({ since, kinds, change: "updated", limit: 20 })).filter((c, i, a) => a.findIndex((x) => x.doc_id === c.doc_id) === i)
            : [];
        const lastRun = await store.getJson<{ at: string }>("last_run");
        const nextOffset = args.offset + rows.length < total ? args.offset + rows.length : null;
        if (args.response_format === "json") {
          const payload = {
            since,
            total,
            results: rows.map(docJson),
            updated: updated.map((u) => ({ id: u.doc_id, title: u.title, kind: u.kind, url: u.url, updated_at: u.at })),
            has_more: nextOffset !== null,
            next_offset: nextOffset,
            index_refreshed_at: lastRun?.at ?? null,
            sources: rows.map((r) => r.url),
          };
          return ok(JSON.stringify(payload), payload);
        }
        if (!rows.length && !updated.length) {
          return ok(`Nothing indexed since ${since} for ${kinds.join(", ")}. Index last refreshed: ${lastRun?.at ?? "never"}. Try an earlier \`since\`, or check ${SITE_ORIGIN}.`);
        }
        const { text, shown } = fit(rows, (xs) =>
          [
            `**${total} document(s) since ${since}** (index refreshed ${lastRun?.at?.slice(0, 16).replace("T", " ") ?? "never"} UTC)`,
            ...xs.map((d) => `- ${dateLabel(d)} · ${KIND_LABELS[d.kind].en} · **${d.title}**${d.summary ? ` — ${d.summary.slice(0, 300)}` : ""}\n  ${d.url} · id \`${d.id}\``),
            updated.length ? `\n**Updated since ${since}:**\n${updated.map((u) => `- ${u.at.slice(0, 10)} · ${u.title}\n  ${u.url}`).join("\n")}` : "",
            nextOffset !== null ? `\n_More: call again with offset=${args.offset + xs.length}._` : "",
          ].join("\n"),
        );
        return ok(shown < rows.length ? `${text}\n_(${rows.length - shown} more omitted for length; use offset=${args.offset + shown}.)_` : text);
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
        if (doc.status !== "indexed") {
          const why: Record<string, string> = { pending: "is not indexed yet", gone: "was removed from laval.ca", empty: "has no extractable text (probably a scanned PDF)", error: "could not be retrieved", too_large: "is too large to index" };
          return fail(`This document ${why[doc.status] ?? `is ${doc.status}`}. Original link: ${doc.url}`);
        }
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

  return server;
}
