// Independent tests (tester 8): identifier search, match_strength, the empty-document message.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { OUTPUT_SCHEMAS } from "../src/mcp";
import { distinctiveTerms, hybridSearch, matchStrength, queryIdentifiers } from "../src/search";
import { Store, type Discovered } from "../src/store";
import { docId } from "../src/text";
import { FakeSite, hashEmbed, makeEnv } from "./helpers";

const ORIGIN = "https://os.example.workers.dev";
const labels = (q: string) => queryIdentifiers(q).map((i) => i.label);
const reOf = (q: string) => queryIdentifiers(q)[0].re;

// ---------- queryIdentifiers ----------

describe("queryIdentifiers", () => {
  it("finds the documented identifiers", () => {
    expect(labels("règlement L-13022")).toEqual(["L-13022"]);
    expect(labels("CDU-1 hauteur")).toEqual(["CDU-1"]);
    expect(labels("contrat DOS-3484")).toEqual(["DOS-3484"]);
    expect(labels("résolution CE-20261118-12")).toEqual(["CE-20261118-12"]);
  });
  it("accepts an en dash and other dashes in the query, and lowercase", () => {
    expect(labels("L–13022")).toEqual(["L-13022"]);
    expect(labels("l-13022")).toEqual(["L-13022"]);
    expect(labels("dos‑3484")).toEqual(["DOS-3484"]);
  });
  it("finds identifiers typed with a space or no dash (as users often write them)", () => {
    // The doc-side regex accepts these spellings; the query side should too.
    expect(labels("règlement L 13022")).toEqual(["L-13022"]);
    expect(labels("règlement L13022")).toEqual(["L-13022"]);
  });
  it("rejects T-4, à-2, and does not see L-13022 inside L-130221 or XL-13022", () => {
    expect(labels("zone T-4 urbain")).toEqual([]);
    expect(labels("de à-2 heures")).toEqual([]);
    const re = reOf("L-13022");
    expect(re.test("Règlement L-130221")).toBe(false);
    expect(re.test("Règlement XL-13022")).toBe(false);
    expect(re.test("Règlement L-13022")).toBe(true);
    expect(re.test("reglement-l-13022.pdf")).toBe(true);
    expect(re.test("Règlement L 13022")).toBe(true);
    expect(re.test("Règlement L13022")).toBe(true);
    expect(re.test("Règlement L–13022")).toBe(true);
  });
  it("several identifiers in one query, deduplicated", () => {
    expect(labels("L-13022 et l-13022, CDU-1 ou DOS-3484")).toEqual(["L-13022", "CDU-1", "DOS-3484"]);
  });
  it("CDU-1 must not count CDU-1-10 (a different by-law, an amendment) as an exact match", () => {
    expect(reOf("CDU-1").test("ADOPTION – RÈGLEMENT CDU-1-10")).toBe(false);
    expect(reOf("L-13022").test("Règlement L-13022-1")).toBe(false);
  });
  it("LIKE wildcards never reach the patterns", () => {
    for (const q of ["L-13_22", "DOS-34%4", "%-1", "L-1302%", "CE-2026%"]) {
      for (const i of queryIdentifiers(q)) for (const p of i.likes) expect(p.slice(1, -1)).not.toMatch(/[%_]/);
    }
    expect(labels("L-13_22")).toEqual([]); // "L-13": one letter, 2 digits
  });
  it("very long queries are handled quickly", () => {
    const q = Array.from({ length: 120 }, (_, i) => `L-${13000 + i}`).join(" ") + " x".repeat(5000);
    const t = Date.now();
    expect(queryIdentifiers(q).length).toBe(120);
    distinctiveTerms(q);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

// ---------- matchStrength ----------

describe("matchStrength", () => {
  const doc = (title: string, summary: string | null = null) => ({ title, url: "https://www.laval.ca/x/", summary });
  it("accent and plural folding, 5+ letter prefix", () => {
    const q = "terrains synthetiques";
    expect(matchStrength([], distinctiveTerms(q), doc("Terrain synthétique"), []).strength).toBe("strong");
    expect(matchStrength([], distinctiveTerms("déneigement"), doc("x"), ["Le DENEIGEMENT des rues"]).strength).toBe("strong");
    // prefix: "collect" (7 letters) matches "collecte"/"collectes"
    expect(matchStrength([], distinctiveTerms("collect"), doc("Collectes des feuilles"), []).strength).toBe("strong");
    // 4 letters: no prefix rule
    expect(matchStrength([], distinctiveTerms("parc"), doc("Parcours"), []).strength).toBe("weak");
  });
  it("identifier present -> strong with matched_identifier; absent -> weak with it in missing_terms", () => {
    const ids = queryIdentifiers("L-13022");
    expect(matchStrength(ids, [], doc("Règlement L-13022"), [])).toEqual({ strength: "strong", identifier: "L-13022", missingTerms: [] });
    expect(matchStrength(ids, [], doc("Règlement L-13021"), [])).toEqual({ strength: "weak", identifier: null, missingTerms: ["L-13022"] });
  });
  it("4+ distinctive words allow one missing", () => {
    const t = distinctiveTerms("collecte feuilles mortes lundi novembre");
    expect(matchStrength([], t, doc("Collecte des feuilles mortes"), ["chaque lundi"]).strength).toBe("strong");
  });
});

// ---------- fixtures through hybridSearch and MCP ----------

/** English words used by the fake embedding as their French equivalents, so the vector search finds the right French documents. */
const EN_FR: Record<string, string> = {
  snow: "déneigement",
  removal: "déneigement",
  policy: "politique",
  garbage: "ordures",
  collection: "collecte",
  schedule: "horaire",
  councillor: "conseiller",
  councillors: "conseillers",
  district: "district",
  pool: "piscine",
  pools: "piscines",
  hours: "horaire",
  permit: "permis",
  fence: "clôture",
  tree: "arbre",
  cutting: "abattage",
  leaves: "feuilles",
};
const translate = (t: string) =>
  t
    .split(/(\p{L}+)/u)
    .map((w) => EN_FR[w.toLowerCase()] ?? w)
    .join("");
const bilingualAI = () => ({
  async run(_m: string, input: { text: string[] }) {
    return { data: input.text.map((t) => hashEmbed(translate(t))), shape: [input.text.length, 1024] };
  },
  async toMarkdown() {
    return [{ name: "x", format: "error", error: "offline" }];
  },
});

const U = (p: string) => `https://www.laval.ca/${p}`;
const DOCS: { url: string; kind: Discovered["kind"]; title: string; text: string; date?: string }[] = [
  { url: U("reglements-permis/index-reglements/l-13022/"), kind: "by_law", title: "Règlement L-13022 sur les terrains synthétiques", text: "Ce règlement encadre l'aménagement des terrains synthétiques dans les parcs municipaux." },
  { url: U("documents/900001/"), kind: "council_document", title: "AVIS DE MOTION – RÈGLEMENT L-13022", text: "Avis de motion est donné du règlement numéro L-13022 modifiant les parcs." },
  { url: U("parcs/terrains-sports/"), kind: "page", title: "Terrains de sport", text: "Les terrains synthétiques sont régis par le règlement L 13022 adopté en 2026." },
  { url: U("reglements-permis/index-reglements/xl-13022/"), kind: "by_law", title: "Règlement XL-13022 sur autre chose", text: "Un règlement différent sur les terrains synthétiques et les stationnements." },
  { url: U("reglements-permis/index-reglements/l-130221/"), kind: "by_law", title: "Règlement L-130221", text: "Règlement sur les terrains synthétiques, numéro voisin." },
  { url: U("reglements-permis/index-reglements/code-urbanisme/"), kind: "by_law", title: "Code de l'urbanisme (CDU)", text: "Le Code de l'urbanisme, règlement CDU-1, fixe la hauteur maximale des bâtiments et les marges de recul." },
  { url: U("documents/900010/"), kind: "council_document", title: "ADOPTION – RÈGLEMENT CDU-1-10", text: "Adoption du règlement CDU-1-10 modifiant le zonage d'un lot." },
  { url: U("documents/900014/"), kind: "council_document", title: "ADOPTION – RÈGLEMENT CDU-1-14", text: "Adoption du règlement CDU-1-14 modifiant le zonage d'un autre lot." },
  { url: U("documents/900020/"), kind: "council_document", title: "Octroi du contrat DOS-3484", text: "Le comité exécutif octroie le contrat DOS-3484 pour le déneigement du secteur 3." },
  { url: U("documents/900030/"), kind: "council_document", title: "Résolution CE-20261118-12", text: "Résolution CE-20261118-12 du comité exécutif sur le budget." },
  { url: U("wp-content/uploads/2026/10/reglement-L-13278.pdf"), kind: "attachment", title: "Avis de promulgation (PDF – Avis publics)", text: "Avis public de promulgation d'un règlement sur les clôtures." },
  { url: U("environnement/deneigement/politique/"), kind: "page", title: "Politique de déneigement", text: "La politique de déneigement de la Ville décrit l'ordre de déneigement des rues, des trottoirs et des pistes cyclables." },
  { url: U("environnement/collectes/ordures/"), kind: "page", title: "Collecte des ordures ménagères", text: "L'horaire de la collecte des ordures ménagères varie selon votre secteur. Consultez le calendrier des collectes." },
  { url: U("vie-democratique/conseillers/"), kind: "page", title: "Conseillers municipaux", text: "Trouvez le conseiller municipal de votre district électoral et ses coordonnées." },
  { url: U("loisirs/piscines/"), kind: "page", title: "Piscines intérieures", text: "Horaire des bains libres dans les piscines intérieures de Laval." },
  { url: U("permis/cloture/"), kind: "page", title: "Permis pour une clôture", text: "Un permis est requis pour installer une clôture sur votre terrain." },
  { url: U("environnement/arbres/abattage/"), kind: "page", title: "Abattage d'un arbre", text: "Vous devez obtenir un permis pour l'abattage d'un arbre sur un terrain privé." },
  { url: U("environnement/collectes/feuilles/"), kind: "page", title: "Collecte des feuilles mortes", text: "La collecte des feuilles mortes a lieu chaque lundi d'octobre et de novembre." },
];

let env: any;
const idOf = new Map<string, string>();
beforeAll(async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    throw new Error(`direct fetch ${String(u)}`);
  });
  env = makeEnv({ ai: bilingualAI() as any }).env;
  const store = new Store(env.DB);
  const rows: Discovered[] = [];
  for (const d of DOCS) {
    const id = await docId(d.url);
    idOf.set(d.url, id);
    rows.push({ id, url: d.url, source: d.kind === "attachment" ? "attachment" : "x", kind: d.kind, title: d.title, published_on: d.date ?? "2026-10-01", date_precision: "day", staged_text: `${d.title}\n\n${d.text}` });
  }
  await store.upsertDiscovered(rows);
  const r = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), indexOnly: true, maxIndex: 100 });
  expect(r.indexed).toBe(DOCS.length);
  // An unindexed by-law shell titled with an identifier.
  await store.upsertDiscovered([{ id: "0000000000099999", url: U("reglements-permis/index-reglements/l-99999/"), source: "wp:regulation", kind: "by_law", title: "Règlement L-99999", published_on: "2026-10-01" }]);
  // Old-style empty row, and a new-style one.
  env.DB.raw.prepare("UPDATE documents SET status='empty', error='no extractable text (scanned PDF?)' WHERE id='0000000000099999'").run();
  await store.upsertDiscovered([{ id: "0000000000088888", url: U("reglements-permis/index-reglements/l-88888/"), source: "wp:regulation", kind: "by_law", title: "Règlement L-88888" }]);
  env.DB.raw.prepare("UPDATE documents SET status='empty', error='page has only a title: no text and no PDF link on laval.ca' WHERE id='0000000000088888'").run();
});
afterAll(() => vi.unstubAllGlobals());

const search = (query: string, extra: any = {}) => hybridSearch(env, { query, limit: 15, offset: 0, ...extra });
const urls = (r: Awaited<ReturnType<typeof search>>) => r.hits.map((h) => h.doc.url);

describe("identifier ranking", () => {
  it("L-13022: title/URL matches first, then text match, and never XL-13022 or L-130221 as exact", async () => {
    const r = await search("règlement L-13022");
    expect(r.identifiers).toEqual(["L-13022"]);
    const top = urls(r).slice(0, 3);
    expect(top.slice(0, 2).sort()).toEqual([U("documents/900001/"), U("reglements-permis/index-reglements/l-13022/")].sort());
    expect(top[2]).toBe(U("parcs/terrains-sports/"));
    for (const h of r.hits) {
      if (/xl-13022|l-130221/.test(h.doc.url)) expect(h.identifier).toBeNull();
    }
    expect(r.strength).toBe("strong");
  });
  it("lowercase, en dash and multiple identifiers", async () => {
    expect(urls(await search("l-13022"))[0]).toMatch(/l-13022\/|900001/);
    expect(urls(await search("L–13022"))[0]).toMatch(/l-13022\/|900001/);
    const r = await search("DOS-3484 et CE-20261118-12");
    expect(urls(r).slice(0, 2).sort()).toEqual([U("documents/900020/"), U("documents/900030/")].sort());
    expect(r.hits[0].missingTerms.length).toBe(1); // the other identifier
  });
  it("identifier only in the URL ranks first", async () => {
    const r = await search("L-13278");
    expect(urls(r)[0]).toBe(U("wp-content/uploads/2026/10/reglement-L-13278.pdf"));
    expect(r.hits[0].identifier).toBe("L-13278");
  });
  it("CDU-1: the Code de l'urbanisme itself is not pushed below its amendments CDU-1-10 / CDU-1-14", async () => {
    const r = await search("CDU-1 hauteur maximale");
    expect(urls(r)[0]).toBe(U("reglements-permis/index-reglements/code-urbanisme/"));
  });
  it("LIKE wildcards in the query do not over-match", async () => {
    const r = await search("DOS-34%4");
    expect(r.identifiers).toEqual(["DOS-34"]);
    expect(r.hits.every((h) => h.identifier === null)).toBe(true);
    expect(r.strength).toBe("weak");
  });
  it("an unindexed document titled with the identifier is reported", async () => {
    const r = await search("L-99999");
    expect(r.unindexed.map((d) => d.id)).toEqual(["0000000000099999"]);
  });
});

// ---------- MCP contract ----------

const callWorker = (e: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), e, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect() {
  const client = new Client({ name: "t8", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(env) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const schema = OUTPUT_SCHEMAS.laval_search_documents as any;

describe("search_documents contract (match_strength, identifiers)", () => {
  const cases: [string, any][] = [
    ["strong words", { query: "politique de déneigement" }],
    ["identifier", { query: "L-13022" }],
    ["weak", { query: "zorglub des quinconces" }],
    ["none", { query: "zorglub", kinds: ["news_release"] }],
    ["paged", { query: "terrains synthétiques", limit: 1, offset: 2 }],
  ];
  for (const [name, args] of cases) {
    it(`${name}: fields always present, JSON text == structuredContent, schema-valid`, async () => {
      const c = await connect();
      for (const fmt of ["markdown", "json"]) {
        const r: any = await c.callTool({ name: "laval_search_documents", arguments: { ...args, response_format: fmt } });
        const s = r.structuredContent;
        expect(r.isError).toBeFalsy();
        expect(schema.safeParse(s).success).toBe(true);
        expect(s).toHaveProperty("match_strength");
        expect(Array.isArray(s.identifiers)).toBe(true);
        if (s.results.length) expect(["strong", "weak"]).toContain(s.match_strength);
        else expect(s.match_strength).toBeNull();
        for (const i of s.results) {
          expect(["strong", "weak"]).toContain(i.match_strength);
          expect(i).toHaveProperty("matched_identifier");
          expect(Array.isArray(i.missing_terms)).toBe(true);
        }
        if (fmt === "json") expect(JSON.parse(textOf(r))).toEqual(s);
      }
      await c.close();
    });
  }
  it("weak result: message and markdown 'Weak match:' line and per-result tag", async () => {
    const c = await connect();
    const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "zorglub des quinconces" } });
    const s = r.structuredContent;
    expect(s.results.length).toBeGreaterThan(0);
    {
      expect(s.match_strength).toBe("weak");
      expect(s.message).toMatch(/^No close match for "zorglub des quinconces"/);
      expect(textOf(r)).toContain("**Weak match:**");
      expect(textOf(r)).toMatch(/weak match \(missing: /);
    }
    const r2: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "L-13022" } });
    expect(textOf(r2)).toContain("exact match: L-13022");
    expect(r2.structuredContent.message).toBeNull();
    await c.close();
  });
  it("identifier with no indexed document: message names it and lists the unindexed shell", async () => {
    const c = await connect();
    const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "règlement L-99999", response_format: "json" } });
    const s = r.structuredContent;
    expect(s.identifiers).toEqual(["L-99999"]);
    expect(s.message).toContain("L-99999");
    expect(s.message).toContain("Listed on laval.ca but not searchable");
    await c.close();
  });
});

// ---------- English queries against French documents ----------

describe("English queries on French documents (right results, but labelled?)", () => {
  const ENGLISH: [string, string][] = [
    ["snow removal policy", U("environnement/deneigement/politique/")],
    ["garbage collection schedule", U("environnement/collectes/ordures/")],
    ["who is my councillor", U("vie-democratique/conseillers/")],
    ["pool hours", U("loisirs/piscines/")],
    ["fence permit", U("permis/cloture/")],
    ["tree cutting permit", U("environnement/arbres/abattage/")],
    ["leaves collection", U("environnement/collectes/feuilles/")],
  ];
  it("reports how many correct English answers come back weak", async () => {
    const rows: string[] = [];
    let correct = 0;
    let weakCorrect = 0;
    for (const [q, want] of ENGLISH) {
      const r = await search(q, { limit: 6 });
      const ok = urls(r)[0] === want;
      if (ok) correct++;
      if (ok && r.strength === "weak") weakCorrect++;
      rows.push(`${q} -> top ok=${ok} strength=${r.strength} missing=${JSON.stringify(r.hits[0]?.missingTerms)}`);
    }
    console.log(`[tester8] English queries: ${correct}/${ENGLISH.length} correct top result, ${weakCorrect}/${correct} of those labelled weak\n${rows.join("\n")}`);
    expect(correct).toBe(ENGLISH.length);
    // A correct answer should not be labelled "weak ... may be off topic".
    expect(weakCorrect).toBe(0);
  });
  it("MCP message for a correct English result does not say the results may be off topic", async () => {
    const c = await connect();
    const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "snow removal policy", response_format: "json" } });
    expect(r.structuredContent.results[0].url).toBe(U("environnement/deneigement/politique/"));
    expect(r.structuredContent.match_strength).not.toBe("weak");
    await c.close();
  });
});

// ---------- empty-document message ----------

describe("get_document on an empty document", () => {
  it("new reason is shown; old 'scanned PDF?' rows still read sensibly", async () => {
    const c = await connect();
    const n: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "0000000000088888", response_format: "json" } });
    const o: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "0000000000099999", response_format: "json" } });
    const mn = JSON.stringify(n.structuredContent);
    const mo = JSON.stringify(o.structuredContent);
    expect(mn).toContain("has no extractable text (page has only a title: no text and no PDF link on laval.ca)");
    expect(mo).toContain(`This document has no extractable text (possibly a scanned PDF, or a page with only a title). Original link: ${U("reglements-permis/index-reglements/l-99999/")}`);
    await c.close();
  });
  it("old-style empty message should not repeat 'no extractable text' twice", async () => {
    const c = await connect();
    const o: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: "0000000000099999", response_format: "json" } });
    expect(JSON.stringify(o.structuredContent)).not.toMatch(/no extractable text \(no extractable text/);
    await c.close();
  });
});

// ---------- humanizer ----------

describe("humanizer check on new text", () => {
  it("search description, schema descriptions and messages: no em dash, no curly quotes, no AI words", async () => {
    const c = await connect();
    const tools = await c.listTools();
    const t = tools.tools.find((x: any) => x.name === "laval_search_documents")!;
    const weak: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "zorglub des quinconces" } });
    // Not French ("not checked" message) since the looks-French rule.
    const unchecked: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "zorglub quinconce flibuste" } });
    const texts = [t.description ?? "", JSON.stringify(t.outputSchema), textOf(weak), textOf(unchecked)];
    const AI = /\b(crucial|robust|seamless(ly)?|leverage|enhance[sd]?|delve|pivotal|furthermore|moreover|utili[sz]e|comprehensive|streamline)\b/i;
    for (const s of texts) {
      expect(s).not.toMatch(/—/);
      expect(s).not.toMatch(/[‘’“”]/);
      expect(s).not.toMatch(AI);
    }
    await c.close();
  });
});
