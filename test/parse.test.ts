import { describe, expect, it } from "vitest";
import { parseNoticesPage, parseWpList, registryCode, robotsDisallows, titleFromMinutes } from "../src/parse";
import { pdfToText } from "../src/extract";
import { chunkText, cutAtParagraph, htmlToText, pdfLinks, snippet } from "../src/text";
import { ftsQuery } from "../src/search";
import { fakeAI, fixture, fixtureText } from "./helpers";

describe("public notices listing", () => {
  const { items, lastPage } = parseNoticesPage(fixtureText("notices-page1.html"));
  it("finds notices with PDF links, day dates, titles and summaries", () => {
    expect(items.length).toBeGreaterThanOrEqual(5);
    for (const n of items) {
      expect(n.url).toMatch(/^https:\/\/www\.laval\.ca\/wp-content\/uploads\/.+\.pdf$/i);
      expect(n.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(n.title.length).toBeGreaterThan(3);
    }
    expect(items.some((n) => /L-13278/.test(n.summary))).toBe(true);
  });
  it("reads the page count from pagination", () => expect(lastPage).toBeGreaterThan(1));
});

describe("WordPress REST", () => {
  it("parses press releases with decoded titles and HTML bodies", () => {
    const items = parseWpList(fixtureText("wp-press-release.json"));
    expect(items).toHaveLength(3);
    expect(items[0].title).toBe("Politique de déneigement : Laval modernise ses opérations");
    expect(items[0].modified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const text = htmlToText(items[0].contentHtml);
    expect(text.length).toBeGreaterThan(1000);
    expect(text).not.toMatch(/<[a-z]/i);
  });
  it("finds same-site PDF links", () => {
    const items = parseWpList(fixtureText("wp-press-release.json"));
    expect(pdfLinks(items[0].contentHtml, "https://www.laval.ca")).toContain(
      "https://www.laval.ca/wp-content/uploads/2026/11/politique-deneigement-2026.pdf",
    );
  });
  it("handles registry documents without content", () => {
    const items = parseWpList(fixtureText("wp-registry-document.json"));
    expect(items[0].contentHtml).toBe("");
  });
});

describe("registry titles", () => {
  it("reads only the meeting date from coded titles", () => {
    expect(registryCode("CE_PV_HC_09h07_2026_11_11")).toEqual({ isCode: true, date: "2026-11-11" });
    expect(registryCode("CM_PV_ORD_19h00_2026_11_04").date).toBe("2026-11-04");
    expect(registryCode("ATTRIBUTION – CONTRAT DOS-3801").isCode).toBe(false);
  });
  it("takes the readable title from the real minutes PDF", async () => {
    const text = await pdfToText(fakeAI() as any, fixture("registry-142802.pdf").buffer as ArrayBuffer);
    const t = titleFromMinutes(text)!;
    expect(t).toMatch(/^Procès-verbal d.une séance à huis clos du comité exécutif de la Ville de Laval tenue le mercredi 11 novembre 2026 à 9 h 07$/);
  });
});

describe("text utilities", () => {
  it("chunks on paragraph boundaries within size", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Paragraphe ${i} ` + "mot ".repeat(60)).join("\n\n");
    const chunks = chunkText(text, 1400);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(1400);
  });
  it("cuts documents at paragraph boundaries", () => {
    const text = "a".repeat(900) + "\n\n" + "b".repeat(900);
    const { part, next } = cutAtParagraph(text, 0, 1000);
    expect(part).toBe("a".repeat(900));
    expect(next).toBe(900);
  });
  it("makes accent-insensitive snippets", () => {
    expect(snippet("Bla bla. La collecte des déchets a lieu le lundi.", "dechets")).toContain("déchets");
  });
  it("builds FTS queries with by-law numbers as phrases", () => {
    const q = ftsQuery("règlement L-13278 aqueduc")!;
    expect(q).toContain('"L-13278"');
    expect(q).toContain('"aqueduc"*');
  });
  it("reads robots.txt", () => {
    expect(robotsDisallows(fixtureText("robots.txt"))).toEqual(["/wp-admin/"]);
  });
});
