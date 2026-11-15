// Independent tests (tester 6): streetSimilarity's route-number stripping ("… (A-440)") and the
// fuzzy step's hint taken from the best-scoring reading. Plan: phase1-address-tools.md.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddress, resolveAddress, streetKey, streetSimilarity } from "../src/address";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { defaultDatasets, FakeDQ } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => vi.unstubAllGlobals());

const EX = ["Auteuil", "Chomedey", "Duvernay", "Fabreville", "Îles-Laval", "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", "Saint-François", "Saint-Vincent-de-Paul", "Sainte-Dorothée", "Sainte-Rose", "Vimont"];
const DESSERTE = "Desserte sud Laval Ouest (A-440)";

// ---------- pure ----------

describe("streetSimilarity with a route suffix", () => {
  const d = streetKey(DESSERTE);
  it("key of the Desserte ends in \"a 440\"", () => expect(d).toBe("desserte sud laval ouest a 440"));
  it("name without the route scores 1", () => expect(streetSimilarity("desserte sud laval ouest", d)).toBe(1));
  it("full name still scores 1", () => expect(streetSimilarity(d, d)).toBe(1));
  it("\"Route 335\" alone is not stripped (no leading word)", () => {
    expect(streetSimilarity("route", "route 335")).toBe(0);
    expect(streetSimilarity("route 335", "route 335")).toBe(1);
  });
  it("a stripped name that leaves only generic words matches nothing", () => {
    // "Chemin de la Route 335" → bare "chemin": no distinctive word.
    expect(streetSimilarity("chemin", streetKey("Chemin de la Route 335"))).toBe(0);
    expect(streetSimilarity("rue", streetKey("Rue A 12"))).toBe(0);
  });
  it("numbers that are not routes are kept: Montée du Moulin 2 ≠ Montée du Moulin", () => {
    const m2 = streetKey("Montée du Moulin 2");
    expect(m2).toBe("montee moulin 2");
    expect(streetSimilarity("montee moulin", m2)).toBeLessThan(0.6);
  });
  it("never above 1 nor below 0 over a grid of inputs", () => {
    const keys = [
      d, "desserte sud laval ouest", "desserte laval", "route 335", "rue a 12", "montee moulin 2", "autoroute 13",
      "boulevard laval", "rue principale", "a 440", "rue r 335", "chemin route 148", "desserte nord laval ouest a 440",
    ].map(streetKey);
    for (const a of keys) for (const b of keys) {
      const s = streetSimilarity(a, b);
      expect(s, `${a} / ${b}`).toBeGreaterThanOrEqual(0);
      expect(s, `${a} / ${b}`).toBeLessThanOrEqual(1);
    }
  });
});

// ---------- end to end ----------

describe("resolveAddress: the Desserte and route-like names", () => {
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const row = (civic: string, rue: string, ev: string, x: number, y: number) =>
      [civic, `"${rue}"`, `"${ev}"`, civic, "", rue.split(" ")[0], "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    ds.addresses.csv =
      ds.addresses.csv.replace(/\r\n$/, "") +
      "\r\n" +
      [
        row("3000", DESSERTE, "Chomedey", 290000, 5050000),
        // Hypothetical streets (not checked against the City's CSV).
        row("12", "Montée du Moulin 2", "Fabreville", 290300, 5050000),
        row("12", "Route 335", "Saint-François", 290400, 5050000),
        row("12", "Rue A 12", "Vimont", 290500, 5050000),
        row("7", "Chemin de la Route 148", "Laval-Ouest", 290600, 5050000),
      ].join("\r\n") +
      "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
    vi.unstubAllGlobals();
  });

  for (const input of [
    "3000 Desserte sud Laval Ouest",
    "3000, Desserte sud Laval Ouest",
    "3000 Desserte sud Laval Ouest QC",
    "3000 Desserte sud Laval Ouest, Laval",
    "3000, Desserte sud Laval Ouest, Laval QC",
    "3000 Desserte Sud Laval-Ouest",
    "3000 desserte sud laval ouest a-440",
    "3000 Desserte sud Laval Ouest (A440)",
    "3000 Desserte sud Laval Ouest (A-440)",
  ]) {
    it(`${input} → 3000 ${DESSERTE}, Chomedey`, async () => {
      const r = await resolveAddress(od, input);
      expect(r.status, JSON.stringify(r)).toBe("found");
      if (r.status !== "found") return;
      expect(r.match.street).toBe(DESSERTE);
      expect(r.match.ex_ville).toBe("Chomedey");
      expect(["exact", "fuzzy_street"]).toContain(r.quality);
    });
  }
  it("full name with (A-440) is exact", async () => {
    const r = await resolveAddress(od, "3000 Desserte sud Laval Ouest (A-440)");
    expect(r.status === "found" && r.quality).toBe("exact");
  });
  it("Desserte without the route: hint is null, so no \"ex-ville doesn't match\" note", async () => {
    const r = await resolveAddress(od, "3000 Desserte sud Laval Ouest");
    expect(r.status).toBe("found");
    if (r.status === "found") {
      expect(r.quality).toBe("fuzzy_street");
      expect(r.notes.join("|")).not.toMatch(/ex-ville/);
    }
  });

  it("12 Montée du Moulin 2 is exact; 12 Montée du Moulin does not over-match it", async () => {
    const r = await resolveAddress(od, "12 Montée du Moulin 2");
    expect(r.status === "found" && r.match.street).toBe("Montée du Moulin 2");
    const r2 = await resolveAddress(od, "12 Montée du Moulin");
    expect(r2.status, JSON.stringify(r2)).toBe("not_found");
  });
  it("12 Route 335 is exact; \"12 route\" / \"12 Route 336\" do not reach it through stripping", async () => {
    const r = await resolveAddress(od, "12 Route 335");
    expect(r.status === "found" && r.match.street).toBe("Route 335");
    for (const input of ["12 route", "12 Route 336", "12 Chemin de la Route"]) {
      const x = await resolveAddress(od, input);
      expect(x.status, `${input}: ${JSON.stringify(x)}`).toBe("not_found");
    }
  });
  it("Rue A 12: exact by its name; plain \"12 rue\" finds nothing", async () => {
    const r = await resolveAddress(od, "12 Rue A 12");
    expect(r.status === "found" && r.match.street, JSON.stringify(r)).toBe("Rue A 12");
    const x = await resolveAddress(od, "12 rue");
    expect(x.status, JSON.stringify(x)).toBe("not_found");
  });
  it("Chemin de la Route 148: \"7 chemin\" is not a match", async () => {
    const x = await resolveAddress(od, "7 chemin");
    expect(x.status, JSON.stringify(x)).toBe("not_found");
  });

  // Hint kept for a misspelled street that exists in two ex-villes (Rue Principale: Sainte-Rose and
  // Sainte-Dorothée in the default fixture).
  for (const [input, ev] of [
    ["100 rue Principalle, Sainte-Rose", "Sainte-Rose"],
    ["100 rue Principalle, Sainte-Dorothée", "Sainte-Dorothée"],
    ["100 rue Principalle Sainte-Rose", "Sainte-Rose"],
    ["100 rue Principalle Sainte-Dorothée QC", "Sainte-Dorothée"],
    ["100 rue Principalle, Ste-Rose, Laval QC", "Sainte-Rose"],
  ] as const) {
    it(`hinted fuzzy match keeps its hint: ${input} → ${ev}`, async () => {
      const r = await resolveAddress(od, input);
      expect(r.status, JSON.stringify(r)).toBe("found");
      if (r.status === "found") {
        expect(r.quality).toBe("fuzzy_street");
        expect(r.match.street).toBe("Rue Principale");
        expect(r.match.ex_ville).toBe(ev);
      }
    });
  }
  it("misspelled street in two ex-villes, no hint → ambiguous", async () => {
    const r = await resolveAddress(od, "100 rue Principalle");
    expect(r.status, JSON.stringify(r)).toBe("ambiguous");
    if (r.status === "ambiguous") expect(r.candidates.map((c) => c.ex_ville).sort()).toEqual(["Sainte-Dorothée", "Sainte-Rose"]);
  });
  it("not_found stays not_found", async () => {
    for (const input of ["100 rue Inexistante", "3000 rue Laval Ouest", "3000 boulevard Ouest", "3000 autoroute 440"]) {
      const r = await resolveAddress(od, input);
      expect(r.status, `${input}: ${JSON.stringify(r)}`).toBe("not_found");
    }
  });
});

describe("parse: the Desserte options", () => {
  it("\"3000 Desserte Sud Laval-Ouest\": full key first with no hint, then street + ex-ville", () => {
    const p = parseAddress("3000 Desserte Sud Laval-Ouest", EX);
    expect(p.options[0]).toEqual({ key: "desserte sud laval ouest", hint: null });
    expect(p.options).toContainEqual({ key: "desserte sud", hint: "laval ouest" });
  });
});

// Probe: a hypothetical twin "Desserte nord Laval Ouest (A-440)" with the same civic. "nord"/"sud"
// are generic words, so the two score 1.0 and 0.95 — within the 0.05 tie band.
describe("probe: Desserte sud vs a hypothetical Desserte nord at the same civic", () => {
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const row = (civic: string, rue: string, ev: string, x: number, y: number) =>
      [civic, `"${rue}"`, `"${ev}"`, civic, "", rue.split(" ")[0], "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    ds.addresses.csv =
      ds.addresses.csv.replace(/\r\n$/, "") +
      "\r\n" +
      [row("3000", DESSERTE, "Chomedey", 290000, 5050000), row("3000", "Desserte nord Laval Ouest (A-440)", "Chomedey", 290000, 5050100)].join("\r\n") +
      "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
    vi.unstubAllGlobals();
  });
  it("never a silent wrong match: either the sud one, or ambiguous listing it", async () => {
    const r = await resolveAddress(od, "3000 Desserte sud Laval Ouest");
    if (r.status === "found") expect(r.match.street).toBe(DESSERTE);
    else {
      expect(r.status, JSON.stringify(r)).toBe("ambiguous");
      if (r.status === "ambiguous") expect(r.candidates.map((c) => c.street)).toContain(DESSERTE);
    }
  });
  // Currently ambiguous: nord scores 0.9 + 0.05 = 0.9500000000000001, which is >= 1 - 0.05, so it is
  // in the tie band. Safe (not a silent wrong match) and the twin is hypothetical, so documented
  // with it.fails rather than left red; flip to `it` if direction words start to count.
  it.fails("preferred: the exact distinctive + direction match wins (sud)", async () => {
    const r = await resolveAddress(od, "3000 Desserte sud Laval Ouest");
    expect(r.status, JSON.stringify(r)).toBe("found");
  });
});
