// Independent tests: CSV parser, geometry, address normalisation and resolution (plan: phase1-address-tools.md).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddress, resolveAddress, streetKey } from "../src/address";
import { CsvParser, csvRecords, parseCsv } from "../src/csv";
import { distanceToGeometry, parseWkt, pointInGeometry, pointLineDistance, pointSegmentDistance, type Pt } from "../src/geo";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { byteStream, CH, defaultDatasets, FakeDQ, fixtureCsv, SD, SR } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => {
  expect(noDirectFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

// ---------- CSV ----------

describe("CSV parser (RFC 4180)", () => {
  const SAMPLE =
    '﻿NOM,NUMERO,WKT\r\n' +
    '"Vimont, Auteuil",6,"POLYGON  (( 1 2, 3 4,\r\n 5 6, 1 2))"\r\n' +
    'Laval-les-Îles,17,"POINT (1 2)"\r\n' +
    '"Dit ""guillemets""",,\r\n' +
    '\r\n' + // blank line: no record
    'Dernier,9,"x"'; // no final EOL
  const EXPECTED = [
    ["NOM", "NUMERO", "WKT"],
    ["Vimont, Auteuil", "6", "POLYGON  (( 1 2, 3 4,\r\n 5 6, 1 2))"],
    ["Laval-les-Îles", "17", "POINT (1 2)"],
    ['Dit "guillemets"', "", ""],
    ["Dernier", "9", "x"],
  ];

  it("handles BOM, CRLF, quoted commas, quotes and newlines in WKT, trailing empty fields", () => {
    expect(parseCsv(SAMPLE)).toEqual(EXPECTED);
    expect(parseCsv(SAMPLE.replace(/\r\n/g, "\n"))).toEqual(EXPECTED.map((r) => r.map((f) => f.replace(/\r\n/g, "\n"))));
    expect(parseCsv("a,b\rc,d\r")).toEqual([["a", "b"], ["c", "d"]]); // old Mac CR
  });

  it("gives the same rows for every split of the input into two and three chunks", () => {
    for (let i = 0; i <= SAMPLE.length; i++) {
      const p = new CsvParser();
      expect([...p.push(SAMPLE.slice(0, i)), ...p.push(SAMPLE.slice(i)), ...p.end()]).toEqual(EXPECTED);
    }
    for (let i = 0; i <= SAMPLE.length; i += 3) {
      for (let j = i; j <= SAMPLE.length; j += 5) {
        const p = new CsvParser();
        expect([...p.push(SAMPLE.slice(0, i)), ...p.push(SAMPLE.slice(i, j)), ...p.push(SAMPLE.slice(j)), ...p.end()]).toEqual(EXPECTED);
      }
    }
    // One character at a time.
    const p = new CsvParser();
    const rows = [...SAMPLE].flatMap((c) => p.push(c));
    expect([...rows, ...p.end()]).toEqual(EXPECTED);
  });

  it("streams bytes split inside multi-byte UTF-8 characters, keyed by header without BOM", async () => {
    for (const size of [1, 2, 3, 7, 64]) {
      const out = [];
      for await (const r of csvRecords(byteStream(SAMPLE, size))) out.push(r);
      expect(out.length).toBe(4);
      expect(Object.keys(out[0])).toEqual(["NOM", "NUMERO", "WKT"]);
      expect(out[0].NOM).toBe("Vimont, Auteuil");
      expect(out[1].NOM).toBe("Laval-les-Îles");
    }
  });

  it("throws on an unterminated quoted field and on a body over maxBytes", async () => {
    expect(() => parseCsv('a,"b\n')).toThrow();
    await expect(async () => {
      for await (const _ of csvRecords(byteStream("a,b\n" + "1,2\n".repeat(1000), 100), 1000));
    }).rejects.toThrow(/bytes/);
  });

  it("parses the real districts file (22 districts, WKT polygons intact)", () => {
    const rows = parseCsv(fixtureCsv("districts-real.csv"));
    expect(rows[0]).toEqual(["NOM", "NUMERO", "CONSEILLER", "TEL_CELL", "COURRIEL", "WKT"]);
    expect(rows.length).toBe(23);
    for (const r of rows.slice(1)) {
      expect(r.length).toBe(6);
      expect(parseWkt(r[5]).polygons.length).toBeGreaterThan(0);
    }
  });
});

// ---------- geometry ----------

describe("geometry", () => {
  const sq = (x0: number, y0: number, x1: number, y1: number) => `(${x0} ${y0}, ${x1} ${y0}, ${x1} ${y1}, ${x0} ${y1}, ${x0} ${y0})`;
  it("point in polygon with a hole", () => {
    const g = parseWkt(`POLYGON  (${sq(0, 0, 10, 10)}, ${sq(4, 4, 6, 6)})`);
    expect(pointInGeometry([1, 1], g)).toBe(true);
    expect(pointInGeometry([5, 5], g)).toBe(false); // in the hole
    expect(pointInGeometry([11, 5], g)).toBe(false);
    expect(distanceToGeometry([5, 5], g)).toBe(1); // to the hole's ring
    expect(distanceToGeometry([1, 1], g)).toBe(0);
  });
  it("multipolygons (with holes, Z ordinates, extra spaces)", () => {
    const g = parseWkt(`MULTIPOLYGON Z ((( 0 0 1, 10 0 1, 10 10 1, 0 10 1, 0 0 1),( 4 4 1, 6 4 1, 6 6 1, 4 6 1, 4 4 1)), ((20 20 0, 30 20 0, 30 30 0, 20 30 0, 20 20 0)))`);
    expect(g.polygons.length).toBe(2);
    expect(pointInGeometry([25, 25], g)).toBe(true);
    expect(pointInGeometry([5, 5], g)).toBe(false);
    expect(pointInGeometry([15, 15], g)).toBe(false);
    expect(pointInGeometry([2, 8], g)).toBe(true);
  });
  it("point-to-line and point-to-segment distances", () => {
    expect(pointSegmentDistance([5, 3], [0, 0], [10, 0])).toBe(3);
    expect(pointSegmentDistance([-3, 4], [0, 0], [10, 0])).toBe(5); // beyond the end
    expect(pointSegmentDistance([1, 1], [0, 0], [0, 0])).toBeCloseTo(Math.SQRT2);
    const line: Pt[] = [[0, 0], [10, 0], [10, 10]];
    expect(pointLineDistance([12, 5], line)).toBe(2);
    expect(pointLineDistance([5, -1], line)).toBe(1);
    const ml = parseWkt("MULTILINESTRING ((0 0, 10 0), (100 100, 100 200))");
    expect(distanceToGeometry([100, 150], ml)).toBe(0);
    expect(distanceToGeometry([5, 7], ml)).toBe(7);
    expect(distanceToGeometry([3, 4], parseWkt("POINT  ( 0 0)"))).toBe(5);
    expect(distanceToGeometry([3, 4], parseWkt("GEOMETRYCOLLECTION (POINT (0 0), LINESTRING (3 0, 3 10))"))).toBe(0);
  });
  it("rejects malformed WKT", () => {
    expect(() => parseWkt("POLYGON ((0 0, 1 1)")).toThrow();
    expect(() => parseWkt("CIRCLE (0 0 5)")).toThrow();
    expect(parseWkt("POINT EMPTY").points).toEqual([]);
  });
  it("real data: City Hall (1 place du Souvenir) is in district 12 Souvenir-Labelle and sector 3 Chomedey, and nowhere else", () => {
    for (const [file, idCol, expected] of [["districts-real.csv", 1, "12"], ["sectors-real.csv", 1, "3"]] as const) {
      const rows = parseCsv(fixtureCsv(file)).slice(1);
      const hits = rows.filter((r) => pointInGeometry(CH, parseWkt(r[r.length - 1])));
      expect(hits.map((r) => r[idCol])).toEqual([expected]);
    }
  });
});

// ---------- normalisation ----------

describe("address normalisation", () => {
  it("expands abbreviations, strips accents, punctuation, link words", () => {
    expect(streetKey("Boulevard du Curé-Labelle")).toBe(streetKey("boul. cure labelle"));
    expect(streetKey("Boulevard Curé-Labelle")).toBe(streetKey("bd Curé Labelle"));
    expect(streetKey("Boulevard Curé-Labelle")).toBe(streetKey("BLVD CURE-LABELLE"));
    expect(streetKey("Avenue des Bois")).toBe(streetKey("av. des bois"));
    expect(streetKey("Avenue des Bois")).toBe(streetKey("ave Bois"));
    expect(streetKey("Chemin du Bord-de-l'Eau")).toBe(streetKey("ch. bord de l’eau"));
    expect(streetKey("Montée Saint-François")).toBe(streetKey("mtee st-francois"));
    expect(streetKey("Place du Souvenir")).toBe(streetKey("pl. Souvenir"));
    expect(streetKey("Terrasse Garand")).toBe(streetKey("terr Garand"));
    expect(streetKey("Route 125")).toBe(streetKey("rte 125"));
    expect(streetKey("Rue Sainte-Rose")).toBe(streetKey("rue ste rose"));
    expect(streetKey("Boulevard Saint-Martin Ouest")).toBe(streetKey("boul st-martin o"));
    expect(streetKey("Boulevard Lévesque Est")).toBe(streetKey("bd levesque e"));
  });

  it("parses civic letters, units, postal codes, Laval QC, ex-ville hints", () => {
    const places = ["Chomedey", "Sainte-Rose", "Sainte-Dorothée"];
    const a = parseAddress("209A boul. Curé-Labelle, Sainte-Rose, Laval QC H7L 2Z9", places);
    expect(a).toMatchObject({ civic: 209, letter: "A" });
    expect(a.options[0]).toMatchObject({ key: streetKey("Boulevard Curé-Labelle"), hint: "sainte rose" });
    expect(parseAddress("209 A boul Curé-Labelle", places)).toMatchObject({ civic: 209, letter: "A" });
    const u = parseAddress("1 place du Souvenir, app. 4, Laval (Québec)", places);
    expect(u.civic).toBe(1);
    expect(u.options[0].key).toBe(streetKey("Place du Souvenir"));
    for (const s of ["1 place du Souvenir #305", "1 place du Souvenir, apt 305", "1 place du Souvenir unité 2", "1 place du Souvenir suite 200", "305-1 place du Souvenir"]) {
      const p = parseAddress(s, places);
      expect(p.civic, s).toBe(1);
      expect(p.options[0].key, s).toBe(streetKey("Place du Souvenir"));
    }
    // Ex-ville at the end without a comma.
    const t = parseAddress("100 rue Principale Sainte-Dorothée", places);
    expect(t.options.some((o) => o.key === streetKey("Rue Principale") && o.hint === "sainte dorothee")).toBe(true);
    // A direction letter after the street is not a civic letter.
    expect(parseAddress("100 boul St-Martin O", places)).toMatchObject({ civic: 100, letter: "" });
  });
});

// ---------- resolution against imported fixtures ----------

describe("address resolution", () => {
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const dq = new FakeDQ();
    const r = await runOpenData(env, { fetch: dq.fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
  });

  const found = async (input: string) => {
    const r = await resolveAddress(od, input);
    if (r.status !== "found") throw new Error(`${input}: ${JSON.stringify(r)}`);
    return r;
  };

  it("exact matches with abbreviations, accents, units and Laval/QC/postal noise", async () => {
    for (const s of ["1 place du Souvenir", "1 PL. SOUVENIR", "1 place du Souvenir, Laval, QC H7V 3Z4", "1 place du Souvenir app 3", "1 Place du Souvenir #12, Chomedey"]) {
      const r = await found(s);
      expect(r.quality, s).toBe("exact");
      expect([r.match.x, r.match.y], s).toEqual(CH);
    }
    expect((await found("393 ch. du bord de l'eau")).match.street).toBe("Chemin du Bord-de-l'Eau");
    expect((await found("1500 mtee st-francois")).match.street).toBe("Montée Saint-François");
    expect((await found("250 av des bois")).match.street).toBe("Avenue des Bois");
    expect((await found("55 rue ste-rose")).match.street).toBe("Rue Sainte-Rose");
  });

  it("the French (Canada Post) format with a comma after the civic number: \"1, place du Souvenir\"", async () => {
    // BUG: src/address.ts:95-108 splits on commas first, so the civic number is a part of its own and the street is lost.
    for (const s of ["1, place du Souvenir", "1, place du Souvenir, Laval (Québec) H7V 3Z4", "209A, boul. Curé-Labelle, Sainte-Rose"]) {
      const r = await resolveAddress(od, s);
      expect(r.status, s).toBe("found");
    }
  });

  it("civic letters: 209A is the A, 209 is the plain one, 209B is flagged approximate", async () => {
    const a = await found("209A boul. Curé-Labelle");
    expect(a.match.letter).toBe("A");
    expect(a.match.x).toBe(SR[0] + 5);
    const plain = await found("209 boul. Curé-Labelle");
    expect(plain.match.letter).toBe("");
    // No 209B: either flagged approximate or candidates 209 / 209A, with a note; never a silent exact match.
    const b = await resolveAddress(od, "209B boul. Curé-Labelle");
    if (b.status === "found") expect(b.quality).toBe("nearest_civic");
    else {
      expect(b.status).toBe("ambiguous");
      if (b.status === "ambiguous") expect(b.candidates.map((c) => c.letter).sort()).toEqual(["", "A"]);
    }
    expect((b as any).notes.join(" ")).toMatch(/209B/);
  });

  it("the same street in several ex-villes: candidates, not a guess; an ex-ville hint picks one", async () => {
    const amb = await resolveAddress(od, "100 rue Principale");
    expect(amb.status).toBe("ambiguous");
    if (amb.status !== "ambiguous") return;
    expect(amb.candidates.map((c) => c.ex_ville).sort()).toEqual(["Sainte-Dorothée", "Sainte-Rose"]);
    expect(amb.candidates.length).toBeLessThanOrEqual(5);
    const sr = await found("100 rue Principale, Sainte-Rose");
    expect(sr.match.ex_ville).toBe("Sainte-Rose");
    const sd = await found("100 rue Principale, Ste-Dorothée, Laval");
    expect(sd.match.ex_ville).toBe("Sainte-Dorothée");
    expect(sd.match.x).toBe(SD[0] + 100);
    const sd2 = await found("100 rue Principale Sainte-Dorothee");
    expect(sd2.match.ex_ville).toBe("Sainte-Dorothée");
  });

  it("an approximate number uses the nearest civic on the street, flagged", async () => {
    const r = await found("22 rue Bonaparte");
    expect(r.quality).toBe("nearest_civic");
    expect([20, 24]).toContain(r.match.civic);
    expect(r.notes.join(" ")).toMatch(/nearest/);
  });

  it("a small typo in the street name matches loosely and says so", async () => {
    const r = await found("1 place du Souvenor");
    expect(r.quality).toBe("fuzzy_street");
    expect(r.match.street).toBe("Place du Souvenir");
  });

  it("an unknown street, or no civic number, is not_found (never a guess)", async () => {
    const r = await resolveAddress(od, "12 rue Totalement Inexistante");
    expect(r.status).toBe("not_found");
    const n = await resolveAddress(od, "place du Souvenir");
    expect(n.status).toBe("not_found");
    if (n.status === "not_found") expect(n.suggestions.join(" ")).toMatch(/Place du Souvenir/);
  });

  it("is not_loaded before any import", async () => {
    const { env } = makeEnv();
    expect((await resolveAddress(new OdStore(env.DB), "1 place du Souvenir")).status).toBe("not_loaded");
  });
});

// ---------- the "civic, street" comma fix: edge cases ----------

describe("address resolution: a civic number alone before a comma", () => {
  let od: OdStore;
  const places = ["Chomedey", "Sainte-Rose", "Sainte-Dorothée", "Saint-François", "Fabreville"];
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    // Synthetic ordinal-number streets (the default fixtures have none).
    const row = (civic: string, rue: string, ev: string, x: number, y: number) =>
      [civic, `"${rue}"`, `"${ev}"`, civic, "", rue.split(" ")[1] ?? "", "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    ds.addresses.csv = ds.addresses.csv.replace(/\r\n$/, "") + "\r\n" + [row("12", "3e Avenue", "Chomedey", 284000, 5046000), row("12", "1re Rue", "Fabreville", 279500, 5050500)].join("\r\n") + "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
  });

  it("\"1, place du Souvenir, Laval (Québec) H7V 3Z4\" is City Hall, exact", async () => {
    for (const s of ["1, place du Souvenir, Laval (Québec) H7V 3Z4", "1 , place du Souvenir", "1; place du Souvenir", "1\nplace du Souvenir", "1, pl. du Souvenir, Chomedey"]) {
      const r = await resolveAddress(od, s);
      expect(r.status, s).toBe("found");
      if (r.status !== "found") continue;
      expect(r.quality, s).toBe("exact");
      expect([r.match.x, r.match.y], s).toEqual(CH);
    }
    const a = await resolveAddress(od, "209a, boul Curé-Labelle, Sainte-Rose");
    expect(a.status === "found" && a.match.letter).toBe("A");
  });

  it("ordinal street names (\"12, 3e Avenue\", \"12 1re Rue\") keep the ordinal as part of the street", async () => {
    for (const [s, street] of [["12, 3e Avenue", "3e Avenue"], ["12 3e Avenue", "3e Avenue"], ["12, 1re Rue", "1re Rue"], ["12 1re Rue, Fabreville", "1re Rue"]]) {
      const p = parseAddress(s, places);
      expect(p.civic, s).toBe(12);
      const r = await resolveAddress(od, s);
      expect(r.status, s).toBe("found");
      if (r.status === "found") {
        expect(r.match.street, s).toBe(street);
        expect(r.quality, s).toBe("exact");
      }
    }
  });

  it("a unit marker before the civic number: \"app. 5, 1 place du Souvenir\" is 1 place du Souvenir", async () => {
    const r = await resolveAddress(od, "app. 5, 1 place du Souvenir");
    expect(r.status).toBe("found");
    if (r.status === "found") {
      expect([r.match.x, r.match.y]).toEqual(CH);
      expect(r.notes.join(" ")).toMatch(/unit/);
    }
  });

  it("\"5, 1 place du Souvenir\" (unit, civic without a marker) never resolves to some other address", async () => {
    // Parsed as civic 5 on a street "1 place souvenir": no such street, and the loose match is too weak.
    const r = await resolveAddress(od, "5, 1 place du Souvenir");
    if (r.status === "found") expect([r.match.x, r.match.y]).toEqual(CH);
    else expect(["not_found", "ambiguous"]).toContain(r.status);
  });

  it("a trailing lone number (\"place du Souvenir, 1\") or a number alone (\"1\") is not_found, not a guess", async () => {
    const t = await resolveAddress(od, "place du Souvenir, 1");
    expect(t.status).toBe("not_found");
    if (t.status === "not_found") expect(t.suggestions.join(" ")).toMatch(/Place du Souvenir/);
    for (const s of ["1", "1,", " 1 , ", "209A"]) {
      const r = await resolveAddress(od, s);
      expect(r.status, s).toBe("not_found");
      if (r.status === "not_found") expect(r.reason, s).toMatch(/no street/);
    }
  });

  it("a civic number followed only by an ex-ville (\"1, Chomedey\") does not turn the ex-ville into a street", async () => {
    // BUG (minor): src/address.ts:98-102 merges the lone civic with the next part before ex-ville
    // hints are detected, so "chomedey" becomes the street and "1, Chomedey" resolves loosely to
    // "100 Boulevard Chomedey" (nearest civic). Before the fix it was "no street name found".
    const p = parseAddress("1, Chomedey", places);
    expect(p.options.map((o) => o.key)).not.toContain("chomedey");
    const r = await resolveAddress(od, "1, Chomedey");
    expect(r.status).toBe("not_found");
  });
});
