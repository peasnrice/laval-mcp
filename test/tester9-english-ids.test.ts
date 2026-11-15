// Independent tests (tester 9): English queries (match_strength null), identifier boundaries,
// no-dash / space identifier forms, empty-document message, no spurious "updated" changelog row.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { INSTRUCTIONS, OUTPUT_SCHEMAS } from "../src/mcp";
import { hybridSearch, queryIdentifiers, queryLooksFrench, SPACED_PREFIXES } from "../src/search";
import { Store, type Discovered } from "../src/store";
import { docId } from "../src/text";
import { FakeSite, hashEmbed, makeEnv } from "./helpers";

const ORIGIN = "https://t9.example.workers.dev";
const U = (p: string) => `https://www.laval.ca/${p}`;
const labels = (q: string) => queryIdentifiers(q).map((i) => i.label);

// ---------- 1. English queries: classification ----------

/** Realistic English questions a resident might ask (none has a French word or accent). */
const ENGLISH_QUERIES = [
  "garbage collection schedule",
  "how do I get a building permit",
  "recycling pickup day",
  "parking rules in winter",
  "property tax due date",
  "council meeting minutes",
  "library opening hours",
  "noise complaint",
  "dog licence",
  "road closures this week",
  "water main break",
  "what's new",
  "snow removal",
  "leaf collection",
  "compost bin",
  "pothole repair",
  "swimming lessons",
  "skating rink",
  "day camp registration",
  "pet license",
  "bike paths",
  "bus routes",
  "fire department",
  "job openings",
  "election results",
  "boil water advisory",
  "flood zone",
  "heat wave",
  "community centres",
  "garage sale",
  "parking ticket",
  "speed limit",
  "sidewalk repair",
  "hazardous waste",
  "electronics recycling",
  "Christmas tree pickup",
  "short-term rental",
  "fireworks",
];

describe("queryLooksFrench on realistic English queries", () => {
  it("every English query is recognised as not French (so its strength is not checked)", () => {
    const missed = ENGLISH_QUERIES.filter((q) => queryLooksFrench(q));
    console.log(`[tester9] English queries seen as French: ${missed.length}/${ENGLISH_QUERIES.length}\n  ${missed.join("\n  ")}`);
    expect(missed).toEqual([]);
  });
  it("the 12 example queries from the brief", () => {
    const missed = ENGLISH_QUERIES.slice(0, 12).filter((q) => queryLooksFrench(q));
    expect(missed).toEqual([]); // fails on "noise complaint", "dog licence"
  });
  // French words in the index (production: SELECT mirroring Store.knownWords, 2026-11-15), plus the
  // English words production also has. The query must have MORE than half of its words in it.
  const VOCAB = new Set(
    "taxes municipales foncieres compte stationnement hiver collecte feuilles permis piscine bibliotheque horaire parc canin district information station bus budget police collection library".split(" "),
  );
  it("French queries typed without accents and without function words stay French (words in the index)", () => {
    // "taxes" is also an English word; what counts is that both words are in the (French) index.
    const wrong = ["taxes municipales", "taxes foncieres", "compte taxes", "stationnement hiver", "collecte feuilles", "permis piscine", "bibliotheque horaire", "parc canin"].filter(
      (q) => !queryLooksFrench(q, VOCAB),
    );
    expect(wrong).toEqual([]);
    // Without a vocabulary, nothing but accents / elisions / function words make a query French.
    expect(queryLooksFrench("taxes municipales")).toBe(false);
  });
  it("accents, elisions and French function words always win, with or without a vocabulary", () => {
    for (const q of ["déneigement schedule", "where is the bibliothèque", "pool à Laval", "permit de clôture", "snow removal pour ma rue", "l'horaire library"]) {
      expect(queryLooksFrench(q)).toBe(true);
      expect(queryLooksFrench(q, new Set())).toBe(true);
    }
    // A half-English, half-French query without accent: exactly half is not MORE than half.
    expect(queryLooksFrench("garbage collecte", VOCAB)).toBe(false);
    expect(queryLooksFrench("garbage collecte feuilles", VOCAB)).toBe(true);
  });
  it("ambiguous single words (report)", () => {
    const rows = ["district", "permis", "information", "parc", "station", "pool", "taxes", "bus", "budget", "police", "in the parc", "fence permis", "horaire library"].map(
      (q) => `${JSON.stringify(q)} -> ${queryLooksFrench(q, VOCAB) ? "French (checked)" : "English (null)"}`,
    );
    console.log(`[tester9] ambiguous/mixed:\n  ${rows.join("\n  ")}`);
    // French single words that happen to be English too are checked (French) when the index has them.
    for (const q of ["district", "permis", "information", "parc", "station"]) expect(queryLooksFrench(q, VOCAB)).toBe(true);
    expect(queryLooksFrench("pool", VOCAB)).toBe(false);
  });
});

// ---------- 3. no-dash and space forms ----------

describe("queryIdentifiers: no-dash and space forms", () => {
  it("no-dash form for 1-4 letter prefixes with 3+ digits", () => {
    expect(labels("L13022")).toEqual(["L-13022"]);
    expect(labels("dos3484")).toEqual(["DOS-3484"]);
    expect(labels("CDU1")).toEqual([]); // 1 digit
    expect(labels("ABCD1234")).toEqual(["ABCD-1234"]);
    expect(labels("ABCDE1234")).toEqual([]);
  });
  it("space form only for SPACED_PREFIXES in upper case with 3+ digits", () => {
    expect(SPACED_PREFIXES).toEqual(["L", "CDU", "DOS", "CE", "CM", "SD"]);
    for (const p of SPACED_PREFIXES) expect(labels(`${p} 12345`)).toEqual([`${p}-12345`]);
    expect(labels("l 13022")).toEqual([]);
    expect(labels("dos 3484")).toEqual([]);
    expect(labels("CDU 1")).toEqual([]);
    expect(labels("AB 1234")).toEqual([]);
  });
  it("no false positives on everyday queries", () => {
    for (const q of [
      "ce 2026",
      "A 100",
      "H7N 2K3",
      "H7N2K3",
      "h7v 3z4",
      "MP3",
      "COVID 2019",
      "COVID-19",
      "PDF 2026",
      "en 2026",
      "1500 boulevard Saint-Martin",
      "B2B",
      "Q4 2026",
      "budget 2026",
      "iPhone 15",
      "Windows 10",
      "juin 2026",
      "art. 123",
      "lot 1234567",
      "autoroute A-15",
      "route 335",
    ])
      expect([q, labels(q)]).toEqual([q, []]);
  });
  it("plausible false positives (report): A440 (highway), L 2026, CE 2026", () => {
    const rows = ["A440", "A-440", "L 2026", "CE 2026", "DOS 2026", "R-335", "zone H-123"].map((q) => `${q} -> ${JSON.stringify(labels(q))}`);
    console.log(`[tester9] identifier-like:\n  ${rows.join("\n  ")}`);
  });
});

// ---------- 2. identifier boundaries (regex) ----------

describe("identifier boundaries", () => {
  const re = (q: string) => queryIdentifiers(q)[0].re;
  const cases: [string, string, boolean][] = [
    ["CDU-1", "ADOPTION – RÈGLEMENT CDU-1-10", false],
    ["CDU-1", "CDU–1–14", false],
    ["CDU-1", "CDU-1.10", false],
    ["CDU-1", "CDU-1–10", false],
    ["CDU-1", "Selon le règlement CDU-1.", true],
    ["CDU-1", "(voir CDU-1)", true],
    ["CDU-1", "CDU-1, et CDU-1-10", true],
    ["CDU-1", "CDU1", true],
    ["L-13022", "Règlement L-13022-1", false],
    ["L-13022", "reglement-l-13022-1.pdf", false],
    ["L-13022", "règlements L-13022, L-13023", true],
    ["L-13022", "L-13022/2026", true],
    ["L-13022", "reglement-l-13022.pdf", true],
    ["L-13022-1", "Règlement L-13022-1", true],
    ["L-13022-1", "Règlement L-13022-10", false],
    ["L-13022-1", "Règlement L-13022", false],
  ];
  for (const [q, s, want] of cases) it(`${q} in ${JSON.stringify(s)} -> ${want}`, () => expect(re(q).test(s)).toBe(want));
  it("query punctuation around the identifier", () => {
    expect(labels("CDU-1.")).toEqual(["CDU-1"]);
    expect(labels("(CDU-1)")).toEqual(["CDU-1"]);
    expect(labels("L-13022,")).toEqual(["L-13022"]);
    expect(labels("L-13022/2026")).toEqual(["L-13022"]);
    expect(labels("L-13022-1")).toEqual(["L-13022-1"]);
  });
});

// ---------- fixtures (search + MCP) ----------

/** English words read by the fake embedding as their French equivalents. */
const EN_FR: Record<string, string> = {
  garbage: "ordures", collection: "collecte", schedule: "horaire",
  noise: "bruit", complaint: "plainte", dog: "chien", licence: "licence",
  library: "bibliothèque", opening: "horaire", hours: "horaire",
  skating: "patinoire", rink: "patinoire", pothole: "nid-de-poule", repair: "réparation",
  water: "eau", main: "aqueduc", break: "bris",
};
const translate = (t: string) => t.split(/(\p{L}+)/u).map((w) => EN_FR[w.toLowerCase()] ?? w).join("");
const bilingualAI = () => ({
  async run(_m: string, input: { text: string[] }) {
    return { data: input.text.map((t) => hashEmbed(translate(t))), shape: [input.text.length, 1024] };
  },
  async toMarkdown() {
    return [{ name: "x", format: "error", error: "offline" }];
  },
});

const DOCS: { url: string; kind: Discovered["kind"]; title: string; text: string; date?: string }[] = [
  { url: U("environnement/collectes/ordures/"), kind: "page", title: "Collecte des ordures ménagères", text: "L'horaire de la collecte des ordures ménagères varie selon votre secteur." },
  { url: U("securite/bruit/"), kind: "page", title: "Plainte pour le bruit", text: "Pour une plainte de bruit, appelez le 311. Le bruit excessif est interdit la nuit." },
  { url: U("animaux/licence-chien/"), kind: "page", title: "Licence pour chien", text: "Tout chien doit avoir une licence valide, renouvelée chaque année." },
  { url: U("bibliotheques/horaire/"), kind: "page", title: "Horaire des bibliothèques", text: "L'horaire des bibliothèques de Laval, du lundi au dimanche." },
  { url: U("loisirs/patinoires/"), kind: "page", title: "Patinoires extérieures", text: "Les patinoires extérieures ouvrent en décembre selon la météo." },
  { url: U("travaux/nid-de-poule/"), kind: "page", title: "Réparation des nids-de-poule", text: "Signalez un nid-de-poule au 311 pour sa réparation." },
  { url: U("eau/bris-aqueduc/"), kind: "page", title: "Bris d'aqueduc", text: "En cas de bris d'aqueduc, l'eau peut être coupée dans votre rue." },
  { url: U("parcs/terrains-sports/"), kind: "page", title: "Terrains de sport", text: "Réservation des terrains de soccer et de baseball." },
  { url: U("urbanisme/derogations/"), kind: "page", title: "Dérogations mineures", text: "Une demande de dérogation mineure est étudiée par le comité consultatif d'urbanisme." },
  { url: U("reglements-permis/index-reglements/l-13022-1/"), kind: "by_law", title: "Règlement L-13022-1", text: "Règlement L-13022-1 modifiant le zonage du secteur nord." },
];

let env: any;
beforeAll(async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    throw new Error(`direct fetch ${String(u)}`);
  });
  env = makeEnv({ ai: bilingualAI() as any }).env;
  const store = new Store(env.DB);
  const rows: Discovered[] = [];
  for (const d of DOCS) rows.push({ id: await docId(d.url), url: d.url, source: "x", kind: d.kind, title: d.title, published_on: d.date ?? "2026-10-01", date_precision: "day", staged_text: `${d.title}\n\n${d.text}` });
  await store.upsertDiscovered(rows);
  const r = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), indexOnly: true, maxIndex: 100 });
  expect(r.indexed).toBe(DOCS.length);
});
afterAll(() => vi.unstubAllGlobals());

const callWorker = (e: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), e, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect(e = env) {
  const client = new Client({ name: "t9", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(e) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const schema = OUTPUT_SCHEMAS.laval_search_documents as any;
const search = (query: string, extra: any = {}) => hybridSearch(env, { query, limit: 6, offset: 0, ...extra });

describe("English queries end to end", () => {
  const CASES: [string, string][] = [
    ["garbage collection schedule", U("environnement/collectes/ordures/")],
    ["library opening hours", U("bibliotheques/horaire/")],
    ["water main break", U("eau/bris-aqueduc/")],
    ["noise complaint", U("securite/bruit/")],
    ["dog licence", U("animaux/licence-chien/")],
    ["skating rink", U("loisirs/patinoires/")],
    ["pothole repair", U("travaux/nid-de-poule/")],
  ];
  it("correct top result is never labelled weak / 'may be off topic' (report)", async () => {
    const c = await connect();
    const rows: string[] = [];
    const bad: string[] = [];
    for (const [q, want] of CASES) {
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: q, response_format: "json" } });
      const s = r.structuredContent;
      const ok = s.results[0]?.url === want;
      rows.push(`${q}: top ok=${ok} strength=${s.match_strength} message=${JSON.stringify(s.message?.slice(0, 60))}`);
      if (ok && (s.match_strength === "weak" || /may be off topic/.test(s.message ?? ""))) bad.push(q);
    }
    console.log(`[tester9] English end to end:\n  ${rows.join("\n  ")}`);
    await c.close();
    expect(bad).toEqual([]); // fails for "noise complaint", "dog licence", "pothole repair"
  });
  it("not-checked query: null at top level and per result, message says not checked, markdown has a Note line", async () => {
    const c = await connect();
    const j: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "garbage collection schedule", response_format: "json" } });
    const s = j.structuredContent;
    expect(s.status).toBe("found");
    expect(s.match_strength).toBeNull();
    expect(s.identifiers).toEqual([]);
    for (const i of s.results) {
      expect(i.match_strength).toBeNull();
      expect(i).toHaveProperty("matched_identifier", null);
      expect(Array.isArray(i.missing_terms)).toBe(true);
    }
    expect(s.message).toMatch(/^Match strength not checked: the query is not in French/);
    expect(schema.safeParse(s).success).toBe(true);
    expect(JSON.parse(textOf(j))).toEqual(s);
    const m: any = await c.callTool({ name: "laval_search_documents", arguments: { query: "garbage collection schedule" } });
    const md = textOf(m);
    expect(md).toContain("**Note:** Match strength not checked");
    expect(md).not.toMatch(/weak match/i);
    expect(m.structuredContent).toEqual(s);
    await c.close();
  });
  it("English query with an identifier is checked", async () => {
    const r = await search("what is by-law L-13022-1");
    expect(r.checked).toBe(true);
    expect(r.identifiers).toEqual(["L-13022-1"]);
    expect(r.hits[0].doc.url).toBe(U("reglements-permis/index-reglements/l-13022-1/"));
    expect(r.hits[0].strength).toBe("strong");
    const miss = await search("what is bylaw L-55555");
    expect(miss.checked).toBe(true);
    if (miss.hits.length) expect(miss.strength).toBe("weak");
  });
  it("L-13022 does not take L-13022-1 as an exact match", async () => {
    const r = await search("L-13022");
    for (const h of r.hits) expect(h.identifier).toBeNull();
    expect(r.strength).toBe("weak");
  });
  it("French queries that truly miss stay weak, with the off-topic message", async () => {
    const c = await connect();
    for (const q of ["entretien terrains synthétiques", "dérogation mineure 480 boulevard Armand-Frappier"]) {
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: q, response_format: "json" } });
      const s = r.structuredContent;
      expect(s.results.length).toBeGreaterThan(0);
      expect(s.match_strength).toBe("weak");
      expect(s.message).toMatch(/^No close match for/);
      expect(s.message).toContain("may be off topic");
      expect(schema.safeParse(s).success).toBe(true);
    }
    await c.close();
  });
  it("INSTRUCTIONS and the query description steer to French keywords; schema allows null per result", async () => {
    expect(INSTRUCTIONS).toMatch(/search with French keywords/);
    const c = await connect();
    const t = (await c.listTools()).tools.find((x: any) => x.name === "laval_search_documents")!;
    expect((t.inputSchema as any).properties.query.description).toMatch(/French keywords work best/);
    const item = (t.outputSchema as any).properties.results.items.properties.match_strength;
    expect(JSON.stringify(item)).toContain("null");
    expect(JSON.stringify((t.outputSchema as any).properties.match_strength)).toContain("null");
    await c.close();
  });
});

// ---------- 2b. more than 100 LIKE matches, LIMIT 2000 ----------

async function bigEnv(amendments: number) {
  const e = makeEnv().env as any;
  const db = e.DB.raw;
  const code = U("reglements-permis/index-reglements/cdu-1/");
  const codeId = await docId(code);
  db.exec("BEGIN");
  const ins = db.prepare(
    "INSERT INTO documents (id,url,source,kind,title,published_on,first_seen,last_seen,status,chunk_count,content_hash) VALUES (?,?,?,?,?,?,?,?,'indexed',1,'h')",
  );
  const ch = db.prepare("INSERT INTO chunks (id,doc_id,seq,text) VALUES (?,?,0,?)");
  ins.run(codeId, code, "x", "by_law", "Code de l'urbanisme CDU-1", "2020-01-01", "2026", "2026");
  ch.run(`${codeId}-0`, codeId, "Code de l'urbanisme, règlement CDU-1 sur la hauteur des bâtiments.");
  for (let i = 0; i < amendments; i++) {
    const id = `a${String(i).padStart(15, "0")}`;
    ins.run(id, U(`documents/${700000 + i}/`), "x", "council_document", `ADOPTION – RÈGLEMENT CDU-1-${i + 2}`, "2026-10-01", "2026", "2026");
    ch.run(`${id}-0`, id, `Adoption du règlement CDU-1-${i + 2} modifiant le règlement CDU-1 et le zonage.`);
  }
  db.exec("COMMIT");
  return { e, codeId };
}

describe("identifier with many LIKE matches", () => {
  it("150 amendments: the true title match ranks first", async () => {
    const { e, codeId } = await bigEnv(150);
    const r = await hybridSearch(e, { query: "CDU-1", limit: 6, offset: 0 });
    expect(r.hits[0].doc.id).toBe(codeId);
    expect(r.hits[0].identifier).toBe("CDU-1");
  });
  it("1990 amendments (just under LIMIT 2000): still first, and fast", async () => {
    const { e, codeId } = await bigEnv(1990);
    const t = Date.now();
    const r = await hybridSearch(e, { query: "CDU-1", limit: 6, offset: 0 });
    const ms = Date.now() - t;
    console.log(`[tester9] 1990 LIKE matches: ${ms} ms, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
    expect(r.hits[0].doc.id).toBe(codeId);
    expect(ms).toBeLessThan(5000);
  });
  it("2500 amendments, newer than the Code (over LIMIT 2000; prod has 75): report", async () => {
    const { e, codeId } = await bigEnv(2500);
    const r = await hybridSearch(e, { query: "CDU-1", limit: 6, offset: 0 });
    console.log(`[tester9] 2500 LIKE matches: top is the Code? ${r.hits[0]?.doc.id === codeId} (rank ${r.hits.findIndex((h) => h.doc.id === codeId)})`);
  });
});

// ---------- 4. empty message ----------

describe("empty document message (emptyReason)", () => {
  const cases: [string | null, string][] = [
    ["no extractable text (scanned PDF?)", "This document has no extractable text (possibly a scanned PDF, or a page with only a title). Original link: "],
    ["No extractable text (Scanned PDF?)", "This document has no extractable text (possibly a scanned PDF, or a page with only a title). Original link: "],
    ["no extractable text", "This document has no extractable text. Original link: "],
    ["no extractable text (custom reason)", "This document has no extractable text (custom reason). Original link: "],
    ["page has only a title: no text and no PDF link on laval.ca", "This document has no extractable text (page has only a title: no text and no PDF link on laval.ca). Original link: "],
    ["page has no text of its own; its 2 PDF(s) are indexed separately", "This document has no extractable text (page has no text of its own; its 2 PDF(s) are indexed separately). Original link: "],
    ["something else", "This document has no extractable text (something else). Original link: "],
    [null, "This document has no extractable text. Original link: "],
    ["", "This document has no extractable text. Original link: "],
  ];
  it("each stored error reads as one sentence", async () => {
    const e = makeEnv().env as any;
    const s = new Store(e.DB);
    const c = await connect(e);
    let n = 0;
    for (const [err, want] of cases) {
      const url = U(`reglements-permis/index-reglements/l-${70000 + n}/`);
      const id = `00000000000${70000 + n++}`;
      await s.upsertDiscovered([{ id, url, source: "wp:regulation", kind: "by_law", title: `Règlement L-${70000 + n}` }]);
      e.DB.raw.prepare("UPDATE documents SET status='empty', error=? WHERE id=?").run(err, id);
      for (const fmt of ["json", "markdown"]) {
        const r: any = await c.callTool({ name: "laval_get_document", arguments: { id_or_url: id, response_format: fmt } });
        expect(r.isError).toBeFalsy();
        expect([err, fmt, JSON.stringify(r.structuredContent) + textOf(r)].join(" | ")).toContain(want + url);
      }
    }
    await c.close();
  });
});

// ---------- 5. changelog: no spurious "updated" row ----------

const changesOf = (e: any, id: string) => (e.DB.raw.prepare("SELECT change FROM changes WHERE doc_id = ? ORDER BY seq").all(id) as { change: string }[]).map((r) => r.change);

async function indexStaged(e: any, id: string, url: string, title: string, text: string, modified: string, kind: Discovered["kind"] = "page") {
  const s = new Store(e.DB);
  await s.upsertDiscovered([{ id, url, source: "wp:page", kind, title, published_on: "2026-10-01", source_modified: modified, staged_text: text }]);
  const r = await runCrawl(e, { trigger: "admin", fetcher: new FakeSite(), indexOnly: true, maxIndex: 10 });
  expect(r.errors).toEqual([]);
}

describe("changelog rows on re-index", () => {
  const body = "Le texte du document, assez long pour être indexé correctement par le robot.";
  it("title-only change: no 'updated'; body change: 'updated'", async () => {
    const e = makeEnv().env as any;
    const url = U("x/doc/");
    const id = await docId(url);
    await indexStaged(e, id, url, "Titre A", `Titre A\n\n${body}`, "m1");
    expect(changesOf(e, id)).toEqual(["added"]);
    await indexStaged(e, id, url, "Titre B", `Titre B\n\n${body}`, "m2");
    expect(changesOf(e, id)).toEqual(["added"]);
    await indexStaged(e, id, url, "Titre B", `Titre B\n\n${body} Modifié.`, "m3");
    expect(changesOf(e, id)).toEqual(["added", "updated"]);
  });
  it("multi-paragraph body: change in a later paragraph is logged", async () => {
    const e = makeEnv().env as any;
    const url = U("x/doc2/");
    const id = await docId(url);
    await indexStaged(e, id, url, "T", `T\n\n${body}\n\nParagraphe deux, version un, avec du texte.`, "m1");
    await indexStaged(e, id, url, "T", `T\n\n${body}\n\nParagraphe deux, version deux, avec du texte.`, "m2");
    expect(changesOf(e, id)).toEqual(["added", "updated"]);
  });
  it("text with no title paragraph (single paragraph): a change is logged", async () => {
    const e = makeEnv().env as any;
    const url = U("x/doc3/");
    const id = await docId(url);
    await indexStaged(e, id, url, "T", `${body} Version un.`, "m1");
    await indexStaged(e, id, url, "T", `${body} Version deux.`, "m2");
    expect(changesOf(e, id)).toEqual(["added", "updated"]);
  });
  it("title paragraph is the only difference but the old text had no title paragraph: logged", async () => {
    const e = makeEnv().env as any;
    const url = U("x/doc4/");
    const id = await docId(url);
    await indexStaged(e, id, url, "T", `${body}`, "m1");
    await indexStaged(e, id, url, "T", `T\n\n${body}`, "m2");
    // bodyOf("body") is "" and bodyOf("T\n\nbody") is "body": different, so logged.
    expect(changesOf(e, id)).toEqual(["added", "updated"]);
  });
  it("sections never log; the split parent logs 'updated' when its content changes", async () => {
    // A long page (split into sections): same structure, new text in every chapter.
    const page = (tag: string) => {
      const out: string[] = [];
      for (const t of [1, 2]) {
        out.push(`<h2>TITRE ${t} TITRE NUMERO ${t}</h2>`);
        for (let c = 1; c <= 3; c++) {
          out.push(`<h3>CHAPITRE ${c} CHAPITRE NOMME ${c}</h3>`);
          for (let p = 0; p < 75; p++) out.push(`<p>${tag} titre ${t} chapitre ${c} paragraphe ${p}. ${"Texte réglementaire sur les usages et les bâtiments. ".repeat(27)}</p>`);
        }
      }
      return out.join("\n");
    };
    const url = "https://www.laval.ca/code-test-t9/";
    const site = new FakeSite();
    site.wp["pages"].push({ id: 9501, link: url, title: { rendered: "Code test" }, date: "2026-10-01T10:00:00", modified: "2026-10-01T10:00:00", content: { rendered: page("v1") } } as any);
    const e = makeEnv().env as any;
    const run = async () => {
      for (let i = 0; i < 10; i++) if (!(await runCrawl(e, { trigger: "admin", fetcher: site, maxIndex: 100 })).pending_left) break;
    };
    await run();
    const id = await docId(url);
    expect(changesOf(e, id)).toEqual(["added"]);
    const p = site.wp["pages"].find((x: any) => x.id === 9501)!;
    p.content = { rendered: page("v2") };
    p.modified = "2026-11-10T10:00:00";
    await run();
    const secRows = e.DB.raw.prepare("SELECT COUNT(*) AS n FROM changes c JOIN documents d ON d.id = c.doc_id WHERE d.source = 'section'").get() as any;
    expect(secRows.n).toBe(0);
    // The by-law text changed: the changelog should say so.
    expect(changesOf(e, id)).toEqual(["added", "updated"]);
  });
});
