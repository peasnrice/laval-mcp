// Independent tests (tester 10): the "looks French" rule (accent / elision / function word, or more
// than half of the query's words in the FTS index), Store.knownWords SQL safety, one query, determinism.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { hybridSearch, obviouslyFrench, queryLooksFrench, vocabularyWords } from "../src/search";
import { Store, type Discovered } from "../src/store";
import { docId } from "../src/text";
import { FakeSite, makeEnv } from "./helpers";

const ORIGIN = "https://t10.example.workers.dev";
const U = (p: string) => `https://www.laval.ca/${p}`;

/** The 38 English queries from tester9. */
const ENGLISH = [
  "garbage collection schedule", "how do I get a building permit", "recycling pickup day", "parking rules in winter",
  "property tax due date", "council meeting minutes", "library opening hours", "noise complaint", "dog licence",
  "road closures this week", "water main break", "what's new", "snow removal", "leaf collection", "compost bin",
  "pothole repair", "swimming lessons", "skating rink", "day camp registration", "pet license", "bike paths",
  "bus routes", "fire department", "job openings", "election results", "boil water advisory", "flood zone",
  "heat wave", "community centres", "garage sale", "parking ticket", "speed limit", "sidewalk repair",
  "hazardous waste", "electronics recycling", "Christmas tree pickup", "short-term rental", "fireworks",
];

const DOCS: { url: string; kind: Discovered["kind"]; title: string; text: string }[] = [
  { url: U("environnement/collectes/ordures/"), kind: "page", title: "Collecte des ordures ménagères", text: "L'horaire de la collecte des ordures ménagères varie selon votre secteur." },
  { url: U("securite/bruit/"), kind: "page", title: "Plainte pour le bruit", text: "Pour une plainte de bruit, appelez le 311. Le bruit excessif est interdit la nuit." },
  { url: U("animaux/licence-chien/"), kind: "page", title: "Licence pour chien", text: "Tout chien doit avoir une licence valide, renouvelée chaque année." },
  { url: U("bibliotheques/horaire/"), kind: "page", title: "Horaire des bibliothèques", text: "L'horaire des bibliothèques de Laval, du lundi au dimanche." },
  { url: U("eau/bris-aqueduc/"), kind: "page", title: "Bris d'aqueduc", text: "En cas de bris d'aqueduc, l'eau peut être coupée dans votre rue." },
  { url: U("parcs/terrains-sports/"), kind: "page", title: "Terrains de sport", text: "Réservation des terrains de soccer et de baseball." },
  { url: U("urbanisme/derogations/"), kind: "page", title: "Dérogations mineures", text: "Une demande de dérogation mineure est étudiée par le comité consultatif d'urbanisme." },
  { url: U("taxes/"), kind: "page", title: "Taxes municipales", text: "Le compte de taxes municipales est payable en deux versements." },
  { url: U("stationnement/hiver/"), kind: "page", title: "Stationnement en hiver", text: "Le stationnement de nuit est interdit en hiver lors des opérations de déneigement." },
  { url: U("permis/piscine/"), kind: "page", title: "Permis de piscine", text: "Un permis est requis pour installer une piscine creusée ou hors terre." },
  { url: U("parcs/canin/"), kind: "page", title: "Parc canin", text: "Les parcs canins de Laval sont ouverts toute l'année aux chiens tenus en laisse." },
];

let env: any;
beforeAll(async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    throw new Error(`direct fetch ${String(u)}`);
  });
  env = makeEnv().env;
  const store = new Store(env.DB);
  const rows: Discovered[] = [];
  for (const d of DOCS) rows.push({ id: await docId(d.url), url: d.url, source: "x", kind: d.kind, title: d.title, published_on: "2026-10-01", date_precision: "day", staged_text: `${d.title}\n\n${d.text}` });
  await store.upsertDiscovered(rows);
  const r = await runCrawl(env, { trigger: "admin", fetcher: new FakeSite(), indexOnly: true, maxIndex: 100 });
  expect(r.indexed).toBe(DOCS.length);
});
afterAll(() => vi.unstubAllGlobals());

const search = (query: string, e = env) => hybridSearch(e, { query, limit: 6, offset: 0 });
const callWorker = (e: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), e, { waitUntil() {}, passThroughOnException() {} } as any);
async function connect(e = env) {
  const client = new Client({ name: "t10", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(e) as any }));
  return client;
}

describe("looks-French rule end to end (fixtures)", () => {
  it("all 38 English queries: not checked, strength null overall and per result", async () => {
    const bad: string[] = [];
    for (const q of ENGLISH) {
      const r = await search(q);
      if (r.checked || r.strength !== null || r.hits.some((h) => h.strength !== null)) bad.push(`${q} (checked=${r.checked}, strength=${r.strength})`);
    }
    expect(bad).toEqual([]);
  });
  it("French queries without accents or function words are checked when their words are indexed", async () => {
    for (const q of ["taxes municipales", "stationnement hiver", "permis piscine", "parc canin"]) {
      const r = await search(q);
      expect([q, r.checked]).toEqual([q, true]);
      expect(r.hits.length).toBeGreaterThan(0);
      expect([q, r.strength]).toEqual([q, "strong"]);
    }
  });
  it("French queries that miss stay weak", async () => {
    for (const q of ["entretien terrains synthétiques", "dérogation mineure 480 boulevard Armand-Frappier"]) {
      const r = await search(q);
      expect(r.checked).toBe(true);
      expect([q, r.strength]).toEqual([q, "weak"]);
    }
  });
  it("French nonsense with a function word is checked (weak); without one it is not checked", async () => {
    expect((await search("zorglub des quinconces")).strength).toBe("weak");
    const r = await search("zorglub quinconce flibuste");
    expect(r.checked).toBe(false);
    expect(r.strength).toBeNull();
  });
  it("deterministic: same query, same verdict, ten times", async () => {
    for (const q of ["taxes municipales", "dog licence", "bus routes", "zorglub des quinconces"]) {
      const first = await search(q);
      for (let i = 0; i < 9; i++) {
        const r = await search(q);
        expect([r.checked, r.strength, r.hits.map((h) => [h.doc.id, h.strength])]).toEqual([first.checked, first.strength, first.hits.map((h) => [h.doc.id, h.strength])]);
      }
    }
  });
});

describe("Store.knownWords SQL safety", () => {
  it("returns only indexed words; FTS operators and quotes never reach MATCH unquoted", async () => {
    const s = new Store(env.DB);
    expect(await s.knownWords(["taxes", "piscine", "zorglub"])).toEqual(new Set(["taxes", "piscine"]));
    for (const w of ["AND", "OR", "NOT", "NEAR", "and", "or", "near"]) await expect(s.knownWords([w])).resolves.toBeInstanceOf(Set);
    const nasty = ['"', 'a"b', "taxes*", "^taxes", "text:taxes", "NEAR(taxes piscine)", "l'hiver", "'; DROP TABLE chunks; --", "🚗", "", " ", "taxes OR piscine", "(", ")", "-"];
    const r = await s.knownWords(nasty);
    expect(r).toEqual(new Set());
    expect((env.DB.raw.prepare("SELECT COUNT(*) AS n FROM chunks").get() as any).n).toBeGreaterThan(0);
  });
  it("at most 20 words are looked up", async () => {
    const s = new Store(env.DB);
    const ws = [...Array.from({ length: 25 }, (_, i) => `zz${i}`), "taxes"];
    expect(await s.knownWords(ws)).toEqual(new Set()); // "taxes" is word 26
  });
  it("empty FTS table and missing FTS table: empty set, no throw", async () => {
    const e = makeEnv().env as any;
    const s = new Store(e.DB);
    expect(await s.knownWords(["taxes"])).toEqual(new Set());
    e.DB.raw.exec("DROP TABLE chunks_fts");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await s.knownWords(["taxes"])).toEqual(new Set());
    err.mockRestore();
  });
  it("hostile queries through the MCP tool: never isError", async () => {
    const c = await connect();
    const qs = [
      '"taxes" AND municipales', "taxes OR NEAR(municipales)", "taxe* ^parc text:hiver", "permis -piscine", "parc AND NOT canin",
      "l'hiver qu'est-ce", "🚗 parking 🅿️ stationnement", "'; DROP TABLE chunks; --", 'a"b"c', "\u0000taxes",
      Array.from({ length: 30 }, (_, i) => `mot${i}x`).join(" "),
      "taxes municipales " + "stationnement ".repeat(30),
    ];
    for (const q of qs) {
      const r: any = await c.callTool({ name: "laval_search_documents", arguments: { query: q, response_format: "json" } });
      expect([q, r.isError ?? false]).toEqual([q, false]);
    }
    await c.close();
  });
  it("knownWords failing inside a search: not checked, no error", async () => {
    const e = makeEnv().env as any;
    const s = new Store(e.DB);
    await s.upsertDiscovered([{ id: await docId(U("taxes/")), url: U("taxes/"), source: "x", kind: "page", title: "Taxes municipales", published_on: "2026-10-01", date_precision: "day", staged_text: "Taxes municipales\n\nLe compte de taxes municipales." }]);
    await runCrawl(e, { trigger: "admin", fetcher: new FakeSite(), indexOnly: true, maxIndex: 10 });
    const prep = e.DB.prepare;
    e.DB.prepare = (sql: string) => (/json_each\(\?1\) j/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("D1_ERROR: fts5: syntax error"); } }) } : prep(sql));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await search("taxes municipales", e);
    err.mockRestore();
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.checked).toBe(false);
    expect(r.strength).toBeNull();
  });
});

describe("performance", () => {
  it("one knownWords statement per search, and none for obviously French or identifier queries", async () => {
    const prep = env.DB.prepare;
    const sqls: string[] = [];
    env.DB.prepare = (sql: string) => {
      sqls.push(sql);
      return prep(sql);
    };
    try {
      const count = async (q: string) => {
        sqls.length = 0;
        await search(q);
        return sqls.filter((x) => /chunks_fts MATCH '"'/.test(x)).length;
      };
      expect(await count("taxes municipales")).toBe(1);
      expect(await count(Array.from({ length: 25 }, (_, i) => `mot${i}x taxes`).join(" "))).toBeLessThanOrEqual(1);
      expect(await count("déneigement")).toBe(0);
      expect(await count("politique de stationnement")).toBe(0);
      expect(await count("L-13022")).toBe(0);
    } finally {
      env.DB.prepare = prep;
    }
  });
});

describe("unit: obviouslyFrench / vocabularyWords edge cases (report)", () => {
  it("English words that are also French function words make a query French (report)", () => {
    const rows = ["my son school", "la fitness hours", "est time zone", "il trailer", "ce exam", "par 3 golf", "pas de deux"].map((q) => `${q} -> ${obviouslyFrench(q)}`);
    console.log(`[tester10] function-word collisions:\n  ${rows.join("\n  ")}`);
  });
  it("numbers do not count; a query of numbers only counts as French", () => {
    expect(vocabularyWords("budget 2026")).toEqual(["budget"]);
    expect(queryLooksFrench("2026", new Set())).toBe(true);
    expect(queryLooksFrench("budget 2026", new Set(["budget"]))).toBe(true);
  });
});
