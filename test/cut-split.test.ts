// Independent tests (tester 2): cutAtParagraph (sentence/space preference, paging), bySize re-cuts,
// and section headers counted in sizing. Plan: split-long-documents.md.
import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../src/config";
import { chunkText, cutAtParagraph, needsSplit, splitSections } from "../src/text";

const bytes = (s: string) => new TextEncoder().encode(s).length;
const wellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

/** Pages the text the way get_document does; returns parts and the raw [offset, next) windows. */
function page(text: string, max: number, start = 0) {
  const parts: string[] = [];
  const windows: [number, number][] = [];
  let off: number | null = start;
  let guard = 0;
  while (off !== null) {
    if (guard++ > text.length + 5) throw new Error("no progress");
    const { part, next }: { part: string; next: number | null } = cutAtParagraph(text, off, max);
    if (next !== null && next <= off) throw new Error(`next ${next} did not advance past ${off}`);
    parts.push(part);
    windows.push([off, next ?? text.length]);
    off = next;
  }
  return { parts, windows };
}

const strip = (s: string) => s.replace(/\s+/g, "");

describe("cutAtParagraph", () => {
  const word = () => "règlement";
  const inputs: [string, string, number][] = [
    ["prose with paragraphs", Array.from({ length: 200 }, (_, i) => `Paragraphe ${i}. ${"Les marges de recul sont prescrites. ".repeat(5 + (i % 7))}`).join("\n\n"), 1000],
    ["one paragraph of sentences", "Une phrase courte ici. ".repeat(3000), 1000],
    ["words only, no sentence end", `${word()} `.repeat(5000), 1000],
    ["no spaces at all", "x".repeat(25_000), 1000],
    ["all '. '", ". ".repeat(10_000), 1000],
    ["exactly max long", "a b ".repeat(250), 1000],
    ["max + 1", "a b ".repeat(250) + "c", 1000],
    ["newlines only", "\n".repeat(5000), 1000],
    ["single '\\n' lines", "ligne de texte\n".repeat(2000), 1000],
    ["mixed CRLF", "Ligne un.\r\n\r\nLigne deux. ".repeat(800), 1000],
  ];
  for (const [name, text, max] of inputs) {
    it(`${name}: always advances, every part ≤ max, nothing lost or duplicated`, () => {
      const { parts, windows } = page(text, max);
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(max);
      // Windows tile the text exactly: contiguous, no overlap, from 0 to the end.
      expect(windows[0][0]).toBe(0);
      for (let i = 1; i < windows.length; i++) expect(windows[i][0]).toBe(windows[i - 1][1]);
      expect(windows[windows.length - 1][1]).toBe(text.length);
      // Each part is its window trimmed: only whitespace is dropped.
      windows.forEach(([a, b], i) => expect(parts[i]).toBe(text.slice(a, b).trim()));
      expect(strip(parts.join(""))).toBe(strip(text));
    });
  }

  it("never cuts mid-word when a space exists past the half-way point", () => {
    const text = Array.from({ length: 3000 }, (_, i) => `mot${i}`).join(" ");
    const { windows } = page(text, 997);
    for (const [, b] of windows.slice(0, -1)) {
      expect(text[b] === " " || text[b - 1] === " ").toBe(true);
    }
  });

  it("prefers a paragraph break, then a sentence end, then a space", () => {
    const max = 1000;
    const para = "a".repeat(600) + "\n\n" + "b. ".repeat(200) + "c ".repeat(300);
    expect(cutAtParagraph(para, 0, max).next).toBe(600);
    const sent = "a ".repeat(300) + "Fin de phrase. " + "mot ".repeat(300);
    const r = cutAtParagraph(sent, 0, max);
    expect(sent.slice(0, r.next!).endsWith("Fin de phrase.")).toBe(true);
    const sp = "mot ".repeat(400);
    const s = cutAtParagraph(sp, 0, max);
    expect(sp[s.next!]).toBe(" ");
  });

  it("offset near the end and past the end", () => {
    const t = "Une phrase. ".repeat(500);
    expect(cutAtParagraph(t, t.length - 3, 1000)).toEqual({ part: t.slice(-3).trim(), next: null });
    expect(cutAtParagraph(t, t.length, 1000)).toEqual({ part: "", next: null });
    expect(cutAtParagraph(t, t.length + 50, 1000)).toEqual({ part: "", next: null });
  });

  it("a sentence end right at the limit is kept with its period", () => {
    const t = "x".repeat(998) + ". " + "y".repeat(2000);
    const r = cutAtParagraph(t, 0, 1000);
    expect(r.part.endsWith(".")).toBe(true);
    expect(r.next).toBe(999);
  });

  it("does not split a surrogate pair (emoji) when there is no space to cut at", () => {
    // No spaces: the hard cut at offset+max lands between the two halves of an emoji.
    const t = "a" + "😀".repeat(5000);
    const { parts } = page(t, 1000);
    for (const p of parts) expect(wellFormed(p), "a part has a lone surrogate").toBe(true);
  });
});

// ---------- splitSections: bySize re-cuts and the header in sizing ----------

const HEADER = (docTitle: string, id = "0123456789abcdef") => (title: string, page: number | null) =>
  `${docTitle} — ${title}\n\nSection de / part of: ${docTitle} (id ${id})${page ? ` · page ${page}` : ""}`;

function checkAll(text: string, docTitle: string, pages?: number[]) {
  const header = HEADER(docTitle);
  const secs = splitSections(text, pages, { header });
  for (const s of secs) {
    const staged = `${header(s.title, s.page)}\n\n${s.text}`;
    expect(chunkText(staged).length, s.title).toBeLessThanOrEqual(DEFAULTS.maxChunksPerDoc);
    expect(bytes(staged), s.title).toBeLessThanOrEqual(DEFAULTS.maxTextBytes);
    expect(needsSplit(staged), s.title).toBe(false);
  }
  return secs;
}

describe("splitSections sizing", () => {
  it("very many short paragraphs (~700 chars → 1 chunk each) all fit with the header", () => {
    // Two 700-char pieces don't merge (700+700+2 > 1400): one chunk per ~702 chars, so 300k chars
    // would be ~427 chunks. bySize must cut smaller.
    const p = (i: number) => `p${i} ` + "z".repeat(695 - String(i).length);
    const text = Array.from({ length: 3000 }, (_, i) => p(i)).join("\n\n");
    expect(needsSplit(text)).toBe(true);
    const secs = checkAll(text, "Règlement très long");
    expect(secs.length).toBeGreaterThan(5);
    // Nothing dropped.
    expect(strip(secs.map((s) => s.text).join(""))).toBe(strip(text));
  });

  it("tiny paragraphs (a few chars each) terminate and fit", () => {
    const text = Array.from({ length: 120_000 }, (_, i) => `l${i}`).join("\n\n");
    const secs = checkAll(text, "Liste");
    expect(strip(secs.map((s) => s.text).join(""))).toBe(strip(text));
  });

  it("a section right at a boundary with a very long document title still fits", () => {
    const title = "Règlement L-2000 concernant ".repeat(40).trim(); // ~1.1k chars
    // Each paragraph exactly one chunk (1,400 chars): 400 of them is exactly maxChunksPerDoc without a header.
    const pc = (i: number) => `q${i} ` + "y".repeat(1400 - 2 - String(i).length);
    const text = ["TITRE 1 PREMIER", "CHAPITRE 1 UN", ...Array.from({ length: 400 }, (_, i) => pc(i)), "CHAPITRE 2 DEUX", ...Array.from({ length: 400 }, (_, i) => pc(i + 1000))].join("\n\n");
    const secs = checkAll(text, title);
    expect(secs.length).toBeGreaterThanOrEqual(2);
  });

  it("parts numbered above 9 (and above 99) fit and have unique anchors", () => {
    const pc = (i: number) => `r${i} ` + "x".repeat(1390);
    // ~110 parts of ≤300k → force many parts with a small maxChars
    const text = Array.from({ length: 2000 }, (_, i) => pc(i)).join("\n\n");
    const header = HEADER("Doc");
    const secs = splitSections(text, undefined, { header, maxChars: 20_000 });
    expect(secs.length).toBeGreaterThan(99);
    expect(new Set(secs.map((s) => s.anchor)).size).toBe(secs.length);
    expect(secs.some((s) => /\(?partie 1\d\d\/|Partie 1\d\d\//.test(s.title))).toBe(true);
    for (const s of secs) expect(needsSplit(`${header(s.title, s.page)}\n\n${s.text}`)).toBe(false);
    expect(strip(secs.map((s) => s.text).join(""))).toBe(strip(text));
  });

  it("3-byte characters (bytes, not chars, are the limit) still fit with the header", () => {
    const p = ("€".repeat(60) + " ").repeat(20);
    const text = Array.from({ length: 1500 }, () => p).join("\n\n"); // ~1.8M chars, ~5.5 MB
    const secs = checkAll(text, "Doc €");
    expect(strip(secs.map((s) => s.text).join(""))).toBe(strip(text));
  });

  it("with page offsets, headers with page numbers fit too", () => {
    const pc = (i: number) => `s${i} ` + "y".repeat(1380);
    const text = Array.from({ length: 1200 }, (_, i) => pc(i)).join("\n\n");
    const pages: number[] = [];
    for (let o = 0; o < text.length; o += 3000) pages.push(o);
    const secs = checkAll(text, "Doc paginé", pages);
    expect(secs.every((s) => s.page !== null)).toBe(true);
  });
});
