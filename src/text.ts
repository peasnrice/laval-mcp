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

/** A cut position moved back one unit if it would land inside a surrogate pair (between its two halves), unless that leaves nothing after `from`. */
export function safeCut(text: string, end: number, from = 0): number {
  return end - 1 > from && end < text.length && /[\uDC00-\uDFFF]/.test(text[end]) ? end - 1 : end;
}

/**
 * A cut position that keeps surrogate pairs whole and moves past `from`: back one unit when
 * possible (safeCut), else forward one unit (a part may then exceed its max by one unit).
 */
export function pairCut(text: string, end: number, from = 0): number {
  const e = safeCut(text, end, from);
  return e > 0 && e < text.length && /[\uDC00-\uDFFF]/.test(text[e]) ? e + 1 : e;
}

/** Cut text at a paragraph boundary near `max` characters (never inside a surrogate pair). */
export function cutAtParagraph(text: string, offset: number, max: number): { part: string; next: number | null } {
  if (offset >= text.length) return { part: "", next: null };
  max = max >= 1 ? Math.floor(max) : 1; // 0, negative or NaN would never move forward
  let end = Math.min(text.length, offset + max);
  if (end < text.length) {
    end = pairCut(text, end, offset);
    const para = text.lastIndexOf("\n\n", end);
    // Paragraph break, else end of a sentence, else a space (never mid-word).
    const sentence = text.lastIndexOf(". ", end - 1);
    const sp = text.lastIndexOf(" ", end);
    if (para > offset + max * 0.5) end = para;
    else if (sentence > offset + max * 0.5) end = sentence + 1;
    else if (sp > offset + max * 0.5) end = sp;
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

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** True when the text can't be indexed whole: more than maxChunksPerDoc chunks or maxTextBytes. */
export function needsSplit(text: string): boolean {
  return utf8Bytes(text) > DEFAULTS.maxTextBytes || chunkText(text).length > DEFAULTS.maxChunksPerDoc;
}

// ---------- splitting long documents into sections ----------

export interface Section {
  /** Breadcrumb, e.g. "Titre 7, Chapitre 5 : T4 Urbain" (or "Préambule", "Partie 2/9"). */
  title: string;
  text: string;
  /** Character offset of the section in the input text. */
  start: number;
  /** 1-based first page, when page offsets were given. */
  page: number | null;
  /** URL fragment, unique within the document: "page=812" or "section-titre-7-chapitre-5". */
  anchor: string;
}

export interface SplitOptions {
  /** Maximum section length in characters (default DEFAULTS.sectionChars). */
  maxChars?: number;
  /** Sections shorter than this merge into the next one (default DEFAULTS.minSectionChars). */
  minChars?: number;
  /**
   * The text the caller puts before each section's text (given the section's title and page).
   * Sections are sized with it included, so header + text still fits maxChunksPerDoc and maxTextBytes.
   */
  header?: (title: string, page: number | null) => string;
}

/** Below this size a part always fits (a few chunks); size-splitting stops shrinking there. */
const MIN_CUT_CHARS = 5_000;

interface Crumb {
  label: string;
  name: string;
}
interface Draft {
  start: number;
  end: number;
  crumbs: Crumb[];
  part?: [number, number];
}

const NUM = String.raw`(\d+|[IVXLC]+|[A-Z])(?=$|[\s.:–—-])`;
/** Heading levels in order of preference; each regex runs on a line stripped of markdown marks. */
const LEVELS: { re: RegExp; keyword: string }[][] = [
  [
    { re: new RegExp(`^TITRE\\s+${NUM}`), keyword: "Titre" },
    { re: new RegExp(`^CHAPITRE\\s+${NUM}`), keyword: "Chapitre" },
  ],
  [{ re: new RegExp(`^SECTION\\s+${NUM}`), keyword: "Section" }],
  [
    { re: new RegExp(`^(?:PARTIE|Partie)\\s+${NUM}`), keyword: "Partie" },
    { re: new RegExp(`^(?:ANNEXE|Annexe)\\s+${NUM}`), keyword: "Annexe" },
  ],
];
/** Table-of-contents entry: dot leaders (or a wide gap) then a page number at the end of the line. */
const TOC_LINE = /(?:\.\s?){4,}\s*\d{1,4}\s*$|…{2,}\s*\d{1,4}\s*$|\S {2,}\d{1,4}\s*$/;
const MAX_HEADING_LINE = 200;
const SOFT_HYPHEN = "­";

const stripMarks = (line: string) => line.replace(/^[\s\f#>*_]+/, "").replace(/[\s*_]+$/, "");

const SMALL_WORDS = new Set("de du des la le les et ou à au aux en sur par pour dans d l un une".split(" "));
/** "T4 URBAIN" → "T4 Urbain"; "PLAN D’AMÉNAGEMENT D’ENSEMBLE (PAE)" → "Plan d’Aménagement d’Ensemble (PAE)". */
function headingName(raw: string): string {
  const s = raw.replaceAll(SOFT_HYPHEN, "").replace(/\s+/g, " ").replace(/^[\s.:–—-]+/, "").trim();
  if (/\p{Ll}/u.test(s)) return s; // already mixed case
  return s
    .split(" ")
    .map((w, i) => {
      if (/\d/.test(w) || /^\(.*\)$/.test(w) || (i === 0 && w.length <= 3 && /^\p{Lu}+$/u.test(w))) return w;
      return w
        .toLowerCase()
        .split(/(?<=['’-])/)
        .map((p, j) => {
          const bare = p.replace(/['’-]$/, "");
          if ((i > 0 || j > 0) && (SMALL_WORDS.has(bare) || /['’]$/.test(p))) return p;
          return p.charAt(0).toUpperCase() + p.slice(1);
        })
        .join("");
    })
    .join(" ");
}

interface Heading {
  start: number;
  crumb: Crumb;
  /** Index of the regex within its level (0 = TITRE at level 0). */
  which: number;
}

/** Non-TOC headings of one level inside [from, to). */
function findHeadings(text: string, from: number, to: number, level: number): Heading[] {
  const out: Heading[] = [];
  const re = /[^\n]*(?:\n|$)/g;
  re.lastIndex = from;
  const lines: { start: number; raw: string }[] = [];
  for (let m = re.exec(text); m && m.index < to && m[0]; m = re.exec(text)) lines.push({ start: m.index, raw: m[0].replace(/\n$/, "") });
  for (let i = 0; i < lines.length; i++) {
    const line = stripMarks(lines[i].raw);
    if (!line || line.length > MAX_HEADING_LINE) continue;
    const which = LEVELS[level].findIndex((h) => h.re.test(line));
    if (which < 0) continue;
    const { re: hre, keyword } = LEVELS[level][which];
    const m = hre.exec(line)!;
    // Continuation lines of a wrapped heading (up to the next blank line, at most 2).
    let name = line.slice(m[0].length);
    let toc = TOC_LINE.test(line);
    for (let k = i + 1; k <= i + 2 && k < lines.length && !toc; k++) {
      const next = stripMarks(lines[k].raw);
      if (!next || next.length > MAX_HEADING_LINE || LEVELS.some((lv) => lv.some((h) => h.re.test(next)))) break;
      if (TOC_LINE.test(next)) toc = true;
      const prev = name.trimEnd();
      const hyphen = prev.endsWith(SOFT_HYPHEN) || prev.endsWith("-");
      const caps = !/\p{Ll}/u.test(prev) && !/\p{Ll}/u.test(next);
      if (hyphen) name = prev.replace(/[­]$/, "") + next;
      else if (caps || /^\p{Ll}/u.test(next)) name = `${prev} ${next}`;
      else break;
    }
    if (toc) continue;
    out.push({ start: lines[i].start, crumb: { label: `${keyword} ${m[1]}`, name: headingName(name) }, which });
  }
  return out;
}

/** Split long text into sections by TITRE/CHAPITRE, then SECTION, then PARTIE/ANNEXE, then size. */
export function splitSections(text: string, pages?: number[], opts: SplitOptions = {}): Section[] {
  const maxChars = opts.maxChars ?? DEFAULTS.sectionChars;
  const minChars = opts.minChars ?? DEFAULTS.minSectionChars;
  const header = opts.header;
  const titleOf = (d: Draft) => {
    let title = d.crumbs.length
      ? `${d.crumbs.map((c) => c.label).join(", ")}${d.crumbs[d.crumbs.length - 1].name ? ` : ${d.crumbs[d.crumbs.length - 1].name}` : ""}`
      : d.part
        ? "Partie"
        : "Préambule";
    if (d.part) title += d.crumbs.length ? ` (partie ${d.part[0]}/${d.part[1]})` : ` ${d.part[0]}/${d.part[1]}`;
    return title;
  };
  const pageOf = (d: Draft) => (pages?.length ? pageAt(pages, d.start) : null);
  // A section fits when its text, with the caller's header, can be indexed whole.
  const fits = (d: Draft) => {
    const t = text.slice(d.start, d.end).trim();
    if (t.length > maxChars) return false;
    // A draft not numbered yet may become "… (partie 99/99)": size its header for that.
    const title = titleOf(d.part || !header ? d : { ...d, part: [99, 99] });
    return !needsSplit(header ? `${header(title, pageOf(d))}\n\n${t}` : t);
  };
  const out: Draft[] = [];

  // Cut at paragraphs into parts of at most `max` characters; if a part still doesn't fit
  // (many short paragraphs → too many chunks), cut the whole draft again, smaller.
  const bySize = (d: Draft) => {
    const sub = text.slice(d.start, d.end);
    for (let max = maxChars; ; max = Math.floor(max * 0.9)) {
      const parts: Draft[] = [];
      for (let off: number | null = 0; off !== null; ) {
        const { part, next }: { part: string; next: number | null } = cutAtParagraph(sub, off, max);
        if (part) parts.push({ start: d.start + off, end: next === null ? d.end : d.start + next, crumbs: d.crumbs });
        off = next;
      }
      parts.forEach((p, i) => parts.length > 1 && (p.part = [i + 1, parts.length]));
      if (max <= MIN_CUT_CHARS || parts.every(fits)) {
        out.push(...parts);
        return;
      }
    }
  };

  const split = (d: Draft, level: number) => {
    if (level >= LEVELS.length) return bySize(d);
    const heads = findHeadings(text, d.start, d.end, level);
    if (!heads.length) return split(d, level + 1);
    const drafts: Draft[] = [];
    if (heads[0].start > d.start) drafts.push({ start: d.start, end: heads[0].start, crumbs: d.crumbs });
    let titre: Crumb | null = null;
    heads.forEach((h, i) => {
      let crumbs: Crumb[];
      if (level === 0 && h.which === 0) {
        titre = h.crumb;
        crumbs = [...d.crumbs, h.crumb];
      } else crumbs = [...d.crumbs, ...(level === 0 && titre ? [titre] : []), h.crumb];
      drafts.push({ start: h.start, end: i + 1 < heads.length ? heads[i + 1].start : d.end, crumbs });
    });
    // Tiny sections (a TITRE heading before its first CHAPITRE, a short preamble) join the next one.
    const merged: Draft[] = [];
    for (let i = 0; i < drafts.length; i++) {
      const cur = drafts[i];
      if (text.slice(cur.start, cur.end).trim().length < minChars) {
        if (i + 1 < drafts.length) {
          drafts[i + 1].start = cur.start;
          continue;
        }
        if (merged.length) {
          merged[merged.length - 1].end = cur.end;
          continue;
        }
      }
      merged.push(cur);
    }
    for (const m of merged) {
      if (fits(m)) out.push(m);
      else split(m, level + 1);
    }
  };

  const all: Draft = { start: 0, end: text.length, crumbs: [] };
  if (fits(all)) out.push(all);
  else split(all, 0);

  const used = new Set<string>();
  const unique = (a: string, sep: string) => {
    let s = a;
    for (let n = 2; used.has(s); n++) s = `${a}${sep}${n}`;
    used.add(s);
    return s;
  };
  return out.map((d) => {
    const title = titleOf(d);
    const page = pageOf(d);
    const slug = slugify(d.crumbs.length ? d.crumbs.map((c) => c.label).join(" ") : "preambule") + (d.part ? `-partie-${d.part[0]}` : "");
    const anchor = page !== null ? (used.has(`page=${page}`) ? unique(`page=${page}&section=${slug}`, "-") : unique(`page=${page}`, "-")) : unique(`section-${slug}`, "-");
    return { title, text: text.slice(d.start, d.end).trim(), start: d.start, page, anchor };
  });
}

/** 1-based page containing `offset`, given each page's start offset. */
function pageAt(pages: number[], offset: number): number {
  let lo = 0;
  let hi = pages.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pages[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Minimum body (non-space characters) for a document to count as having text. */
export const MIN_BODY_CHARS = 30;
export const hasBody = (text: string | null | undefined) => !!text && text.replace(/\s/g, "").length >= MIN_BODY_CHARS;
