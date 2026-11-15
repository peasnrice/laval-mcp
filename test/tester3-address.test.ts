// Independent tests (tester 3): every real EX_VILLE value, with and without a comma, and as
// "1, <ex-ville>"; plus street names containing "Laval" (regressions). Plan: phase1-address-tools.md.
import { describe, expect, it } from "vitest";
import { parseAddress, placeKey } from "../src/address";

// EX_VILLE values as published in the City's address CSV.
const EX = ["Auteuil", "Chomedey", "Duvernay", "Fabreville", "Îles-Laval", "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", "Saint-François", "Saint-Vincent-de-Paul", "Sainte-Dorothée", "Sainte-Rose", "Vimont"];

const noAccent = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "");
/** Spellings people type for one ex-ville. */
function variants(ev: string): string[] {
  const v = new Set([ev, ev.toUpperCase(), ev.toLowerCase(), noAccent(ev), noAccent(ev).toLowerCase(), ev.replaceAll("-", " ")]);
  if (ev.startsWith("Saint-")) v.add(ev.replace("Saint-", "St-")).add(ev.replace("Saint-", "St "));
  if (ev.startsWith("Sainte-")) v.add(ev.replace("Sainte-", "Ste-")).add(ev.replace("Sainte-", "Ste "));
  return [...v];
}

const has = (s: string, key: string, hint: string) => parseAddress(s, EX).options.some((o) => o.key === key && o.hint === hint);

describe("each real ex-ville", () => {
  for (const ev of EX) {
    const hint = placeKey(ev);
    describe(ev, () => {
      for (const v of variants(ev)) {
        it(`"100 rue Principale, ${v}": first option is rue principale + hint ${hint}`, () => {
          expect(parseAddress(`100 rue Principale, ${v}`, EX).options[0]).toEqual({ key: "rue principale", hint });
        });
        it(`"100 rue Principale, ${v}, Laval QC H7L 2Z9": same`, () => {
          expect(parseAddress(`100 rue Principale, ${v}, Laval QC H7L 2Z9`, EX).options[0]).toEqual({ key: "rue principale", hint });
        });
        it(`"100 rue Principale ${v}" (no comma) offers rue principale + hint`, () => {
          expect(parseAddress(`100 rue Principale ${v}`, EX).civic).toBe(100);
          expect(has(`100 rue Principale ${v}`, "rue principale", hint)).toBe(true);
        });
        for (const tail of [" QC", " Laval", " Laval QC", " Laval (Québec) H7L 2Z9", ", QC"]) {
          it(`"100 rue Principale ${v}${tail}" (no comma before the ex-ville) offers rue principale + hint`, () => {
            expect(has(`100 rue Principale ${v}${tail}`, "rue principale", hint)).toBe(true);
          });
        }
        it(`"1, ${v}" has no street`, () => {
          expect(parseAddress(`1, ${v}`, EX).options).toEqual([]);
        });
        it(`"1, ${v}, Laval" has no street`, () => {
          expect(parseAddress(`1, ${v}, Laval`, EX).options).toEqual([]);
        });
        it(`"1, ${v} QC" has no street`, () => {
          expect(parseAddress(`1, ${v} QC`, EX).options).toEqual([]);
        });
      }
    });
  }
  it("\"Laval Ouest\" without the hyphen is the ex-ville", () => {
    expect(parseAddress("100 rue Principale, Laval Ouest", EX).options[0]).toEqual({ key: "rue principale", hint: "laval ouest" });
    expect(parseAddress("1, Laval Ouest", EX).options).toEqual([]);
  });
});

describe("regressions: \"Laval\" alone is noise, streets containing \"Laval\" stay streets", () => {
  it("\"1, Laval\" and \"1, Laval QC\": no street", () => {
    expect(parseAddress("1, Laval", EX).options).toEqual([]);
    expect(parseAddress("1, Laval QC", EX).options).toEqual([]);
    expect(parseAddress("1, Ville de Laval", EX).options).toEqual([]);
  });
  it("\"1, place du Souvenir\" → place souvenir", () => {
    const p = parseAddress("1, place du Souvenir, Laval QC", EX);
    expect(p.civic).toBe(1);
    expect(p.options[0]).toEqual({ key: "place souvenir", hint: null });
  });
  it("\"100, boulevard Chomedey\" → boulevard chomedey (not the ex-ville)", () => {
    expect(parseAddress("100, boulevard Chomedey", EX).options[0].key).toBe("boulevard chomedey");
    expect(parseAddress("100, boulevard Chomedey, Laval-des-Rapides", EX).options[0]).toEqual({ key: "boulevard chomedey", hint: "laval rapides" });
  });
  it("\"boulevard de l'Avenir, Laval\" → boulevard avenir", () => {
    expect(parseAddress("1955 boulevard de l'Avenir, Laval", EX).options[0]).toEqual({ key: "boulevard avenir", hint: null });
  });
  it("\"100 rue Laval\" keeps \"rue laval\" as an option; \"100, rue Laval\" too", () => {
    expect(parseAddress("100 rue Laval", EX).options.map((o) => o.key)).toContain("rue laval");
    expect(parseAddress("100, rue Laval", EX).options.map((o) => o.key)).toContain("rue laval");
    expect(parseAddress("100, rue Laval", EX).civic).toBe(100);
  });
  it("\"Desserte sud Laval Ouest (A-440)\" (free text, Chomedey): the full street is the first option", () => {
    const p = parseAddress("3000 Desserte sud Laval Ouest (A-440), Chomedey", EX);
    expect(p.civic).toBe(3000);
    expect(p.options[0]).toEqual({ key: "desserte sud laval ouest a 440", hint: "chomedey" });
  });
  it("\"3000, Desserte sud Laval Ouest\" is merged (a street, not the ex-ville Laval-Ouest)", () => {
    const p = parseAddress("3000, Desserte sud Laval Ouest", EX);
    expect(p.civic).toBe(3000);
    expect(p.options[0].key).toBe("desserte sud laval ouest");
  });
  it("\"100 autoroute Laval\" keeps autoroute laval as an option", () => {
    expect(parseAddress("100 autoroute Laval", EX).options.map((o) => o.key)).toContain("autoroute laval");
  });
  it("\"100 rue Principale, Laval, Sainte-Rose\": hint sainte rose (Laval noise skipped)", () => {
    expect(parseAddress("100 rue Principale, Laval, Sainte-Rose", EX).options[0]).toEqual({ key: "rue principale", hint: "sainte rose" });
  });
});

// ---------- end to end against the imported address table ----------
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { resolveAddress } from "../src/address";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { defaultDatasets, FakeDQ } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

describe("resolveAddress: an address in Îles-Laval, typed without a comma", () => {
  const noDirectFetch = vi.fn(async (input: unknown) => {
    throw new Error(`direct fetch attempted: ${String(input)}`);
  });
  beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
  afterEach(() => {
    expect(noDirectFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const row = (civic: string, rue: string, ev: string, x: number, y: number) =>
      [civic, `"${rue}"`, `"${ev}"`, civic, "", rue.split(" ")[0], "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    ds.addresses.csv = ds.addresses.csv.replace(/\r\n$/, "") + "\r\n" + row("77", "Rue de l'Îlot", "Îles-Laval", 280000, 5055000) + "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
    vi.unstubAllGlobals();
  });
  for (const s of ["77 rue de l'Îlot, Îles-Laval", "77 rue de l'Îlot Îles-Laval", "77 rue de l'Îlot, Îles-Laval QC", "77 rue de l'Îlot Îles-Laval QC", "77 rue de l'Îlot Îles-Laval, Laval QC H7Y 1A1", "77 rue de l'Îlot Îles-Laval Laval QC H7Y 1A1"]) {
    it(`"${s}" is found exactly`, async () => {
      const r = await resolveAddress(od, s);
      expect(r.status, JSON.stringify(r)).toBe("found");
      if (r.status === "found") expect([r.match.ex_ville, r.quality]).toEqual(["Îles-Laval", "exact"]);
    });
  }
});
