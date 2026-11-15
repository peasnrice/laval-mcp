// Independent tests (tester 2): "civic, place" parsing (placeOf) and ex-ville names that contain "Laval".
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddress, resolveAddress } from "../src/address";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { CH, defaultDatasets, FakeDQ } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => {
  expect(noDirectFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

// Area names as spelled in the City's own sector file (test/fixtures/opendata/sectors-real.csv)
// and the districts file: "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", ...
const PLACES = ["Auteuil", "Chomedey", "Duvernay", "Fabreville", "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", "Saint-François", "Sainte-Dorothée", "Sainte-Rose", "Vimont"];
const keys = (s: string) => parseAddress(s, PLACES).options.map((o) => o.key);

describe("parseAddress: a civic number then a comma", () => {
  it("\"12A, boulevard des Laurentides, Pont-Viau\": civic 12, letter A, street, hint Pont-Viau", () => {
    const p = parseAddress("12A, boulevard des Laurentides, Pont-Viau", PLACES);
    expect(p).toMatchObject({ civic: 12, letter: "A" });
    expect(p.options[0]).toEqual({ key: "boulevard laurentides", hint: "pont viau" });
  });
  for (const s of ["1, place du Souvenir", "1 , place du Souvenir", "1 ,place du Souvenir", "1,place du Souvenir"]) {
    it(`${JSON.stringify(s)} is civic 1 + place souvenir`, () => {
      const p = parseAddress(s, PLACES);
      expect(p.civic).toBe(1);
      expect(p.options[0].key).toBe("place souvenir");
    });
  }
  for (const s of ["1, Chomedey", "1, CHOMEDEY", "1, Laval", "1, QC", "1, Laval, QC", "1, Québec", "1, Sainte-Rose", "1, SAINTE-ROSE", "1, Ste-Rose", "1, ste rose", "1, Sainte Rose", "1, Ste-Dorothée", "1, Ste-Dorothee", "1, Chomedey, Laval (Québec)"]) {
    it(`${JSON.stringify(s)} has no street (an ex-ville or noise is not merged into one)`, () => {
      expect(keys(s)).toEqual([]);
    });
  }
  it("\"1 , rue X\" keeps the street", () => {
    expect(parseAddress("1 , rue X", PLACES)).toMatchObject({ civic: 1 });
    expect(keys("1 , rue X")[0]).toBe("rue x");
  });
  it("a street named after an ex-ville is still a street: \"100, boulevard Chomedey\"", () => {
    expect(keys("100, boulevard Chomedey")[0]).toBe("boulevard chomedey");
    expect(keys("55, rue Sainte-Rose")[0]).toBe("rue sainte rose");
  });

  describe("ex-villes whose name contains \"Laval\"", () => {
    // BUG: placeOf (src/address.ts ~97) strips NOISE ("laval") from the part *before* comparing
    // it with the place keys, so "Laval-des-Rapides" becomes "rapides" ≠ "laval rapides".
    for (const s of ["1, Laval-des-Rapides", "1, Laval-Ouest", "1, Laval-sur-le-Lac"]) {
      it(`${JSON.stringify(s)} has no street`, () => {
        expect(keys(s)).toEqual([]);
      });
    }
    for (const [s, hint] of [
      ["100 rue Principale, Laval-des-Rapides", "laval rapides"],
      ["100 rue Principale, Laval-Ouest", "laval ouest"],
      ["100 rue Principale, Laval-sur-le-Lac", "laval sur lac"],
    ] as const) {
      it(`${JSON.stringify(s)} gets the ex-ville hint`, () => {
        const p = parseAddress(s, PLACES);
        expect(p.options[0]).toEqual({ key: "rue principale", hint });
      });
    }
  });
});

describe("resolveAddress with \"civic, ex-ville\" and a Laval-* ex-ville", () => {
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const row = (civic: string, rue: string, ev: string, x: number, y: number) =>
      [civic, `"${rue}"`, `"${ev}"`, civic, "", rue.split(" ")[0], "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    // A third 100 Rue Principale, in Laval-des-Rapides.
    ds.addresses.csv = ds.addresses.csv.replace(/\r\n$/, "") + "\r\n" + row("100", "Rue Principale", "Laval-des-Rapides", 290000, 5050000) + "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
  });

  it("\"1, Chomedey\" and \"1, Sainte-Rose\" are not_found (no street), never a guess", async () => {
    for (const s of ["1, Chomedey", "1, Sainte-Rose", "1, Laval"]) expect((await resolveAddress(od, s)).status, s).toBe("not_found");
  });

  it("\"1, place du Souvenir, Chomedey\" is City Hall", async () => {
    const r = await resolveAddress(od, "1, place du Souvenir, Chomedey");
    expect(r.status).toBe("found");
    if (r.status === "found") expect([r.match.x, r.match.y]).toEqual(CH);
  });

  it("\"100 rue Principale, Laval-des-Rapides\" picks the Laval-des-Rapides one (not ambiguous)", async () => {
    const r = await resolveAddress(od, "100 rue Principale, Laval-des-Rapides");
    expect(r.status).toBe("found");
    if (r.status === "found") expect(r.match.ex_ville).toBe("Laval-des-Rapides");
  });

  it("\"1, Laval-des-Rapides\" is not_found (no street), not a fuzzy street match", async () => {
    expect((await resolveAddress(od, "1, Laval-des-Rapides")).status).toBe("not_found");
  });
});
