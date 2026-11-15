import { parse, type HTMLElement } from "node-html-parser";
import { DEFAULTS } from "./config";

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", ecirc: "ê", ocirc: "ô" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

export const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

const BLOCK = new Set(["p", "div", "section", "article", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "br", "blockquote", "figure", "figcaption", "dl", "dt", "dd", "header", "footer"]);
const SKIP = new Set(["script", "style", "noscript", "svg", "nav", "form", "button", "iframe", "template"]);

/** HTML → readable plain text with paragraph breaks; headings become "## ". */
export function htmlToText(html: string): string {
  const root = parse(html, { blockTextElements: { script: false, style: false, noscript: false } });
  const out: string[] = [];
  const walk = (node: HTMLElement) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        out.push(decodeEntities(child.rawText));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const tag = el.rawTagName?.toLowerCase() ?? "";
      if (SKIP.has(tag) || el.classList?.contains("sr-only")) continue;
      if (tag === "td" || tag === "th") {
        walk(el);
        out.push(" | ");
        continue;
      }
      const block = BLOCK.has(tag);
      if (block) out.push("\n\n");
      if (/^h[1-6]$/.test(tag)) out.push("## ");
      if (tag === "li") out.push("- ");
      walk(el);
      if (block) out.push("\n\n");
    }
  };
  walk(root);
  return normalizeText(out.join(""));
}

export function normalizeText(s: string): string {
  return s
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^(## |- )\s*\n/gm, "")
    .trim();
}

/** Main content of a full laval.ca page (theme uses <main class="main">). */
export function mainHtml(html: string): string {
  const root = parse(html);
  const main = root.querySelector("main") ?? root.querySelector("article") ?? root.querySelector("body") ?? root;
  for (const sel of [".breadcrumb", "[class*=share]", "[class*=sharing]", "nav"]) {
    for (const el of main.querySelectorAll(sel)) el.remove();
  }
  return main.innerHTML;
}

/** PDF links (absolute) found in an HTML fragment, same-site only. */
export function pdfLinks(html: string, origin: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href=["']([^"']+?\.pdf)(?:[?#][^"']*)?["']/gi)) {
    try {
      const u = new URL(decodeEntities(m[1]), origin);
      if (u.origin === origin) out.add(u.href);
    } catch {}
  }
  return [...out];
}

/** Split into ~DEFAULTS.chunkChars pieces on paragraph, then sentence, then word boundaries. */
export function chunkText(text: string, size = DEFAULTS.chunkChars): string[] {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const pieces: string[] = [];
  for (const p of paras) {
    if (p.length <= size) pieces.push(p);
    else {
      let rest = p;
      while (rest.length > size) {
        let cut = rest.lastIndexOf(". ", size);
        if (cut < size * 0.5) cut = rest.lastIndexOf(" ", size);
        if (cut < size * 0.5) cut = size;
        pieces.push(rest.slice(0, cut + 1).trim());
        rest = rest.slice(cut + 1);
      }
      if (rest.trim()) pieces.push(rest.trim());
    }
  }
  const chunks: string[] = [];
  let cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + piece.length + 2 > size) {
      chunks.push(cur);
      cur = piece;
    } else cur = cur ? `${cur}\n\n${piece}` : piece;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export async function sha256Hex(s: string | ArrayBuffer): Promise<string> {
  const data = typeof s === "string" ? new TextEncoder().encode(s) : new Uint8Array(s);
  const d = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const docId = async (url: string) => (await sha256Hex(url)).slice(0, 16);

/** Cut text at a paragraph boundary near `max` characters. */
export function cutAtParagraph(text: string, offset: number, max: number): { part: string; next: number | null } {
  if (offset >= text.length) return { part: "", next: null };
  let end = Math.min(text.length, offset + max);
  if (end < text.length) {
    const para = text.lastIndexOf("\n\n", end);
    if (para > offset + max * 0.5) end = para;
    else {
      const sp = text.lastIndexOf(" ", end);
      if (sp > offset + max * 0.5) end = sp;
    }
  }
  return { part: text.slice(offset, end).trim(), next: end < text.length ? end : null };
}

/** Snippet: window around the first matching query term, on word boundaries. */
export function snippet(text: string, query: string, len = 280): string {
  const flat = text.replace(/\s+/g, " ");
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const hay = norm(flat);
  const terms = norm(query).split(/[^\p{L}\p{N}-]+/u).filter((t) => t.length >= 3);
  let at = -1;
  for (const t of terms) {
    const i = hay.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  let start = Math.max(0, at < 0 ? 0 : at - Math.floor(len / 3));
  if (start > 0) {
    const sp = flat.indexOf(" ", start);
    start = sp >= 0 && sp < start + 30 ? sp + 1 : start;
  }
  let end = Math.min(flat.length, start + len);
  if (end < flat.length) {
    const sp = flat.lastIndexOf(" ", end);
    if (sp > start + len * 0.6) end = sp;
  }
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

/** Cap text to `maxBytes` of UTF-8 (D1 rows are limited to 2,000,000 bytes). */
export function capText(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  const head = new TextDecoder().decode(bytes.slice(0, maxBytes - 200)).replace(/\uFFFD+$/, "");
  return `${head}\n\n[… texte tronqué / text truncated: see the original document]`;
}

/** Minimum body (non-space characters) for a document to count as having text. */
export const MIN_BODY_CHARS = 30;
export const hasBody = (text: string | null | undefined) => !!text && text.replace(/\s/g, "").length >= MIN_BODY_CHARS;
