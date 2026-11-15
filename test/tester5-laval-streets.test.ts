// Independent tests (tester 5): option ordering / "street + laval" last resort in parseAddress, the
// real streets named "…Laval" (and the "Lavallée" near misses) end to end, and the max < 1 guard of
// textParts / cutAtParagraph. Plan: phase1-address-tools.md.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddress, placeKey, resolveAddress, streetKey } from "../src/address";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { textParts } from "../src/store";
import { cutAtParagraph } from "../src/text";
import { defaultDatasets, FakeDQ } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => vi.unstubAllGlobals());

const EX = ["Auteuil", "Chomedey", "Duvernay", "Fabreville", "Îles-Laval", "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", "Saint-François", "Saint-Vincent-de-Paul", "Sainte-Dorothée", "Sainte-Rose", "Vimont"];
const TAILS = ["", " QC", " Laval", " Laval QC", " Laval (Québec) H7L 2Z9", ", Laval-des-Rapides"];
const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// The streets with "Laval" in their name (City CSV) and the two "Lavallée" near misses.
const STREETS: { rue: string; ev: string; civic: string; input: string }[] = [
  { rue: "Avenue Laval", ev: "Laval-des-Rapides", civic: "10", input: "avenue Laval" },
  { rue: "Boulevard Laval", ev: "Laval-des-Rapides", civic: "524", input: "boulevard Laval" },
  { rue: "Desserte sud Laval Ouest (A-440)", ev: "Chomedey", civic: "3000", input: "Desserte sud Laval Ouest (A-440)" },
  { rue: "Rue Notre-Dame-de-Laval", ev: "Sainte-Rose", civic: "12", input: "rue Notre-Dame-de-Laval" },
  { rue: "Avenue Lavallée", ev: "Saint-Vincent-de-Paul", civic: "10", input: "avenue Lavallée" },
  { rue: "Rue Flore-Lavallée", ev: "Auteuil", civic: "10", input: "rue Flore-Lavallée" },
];

const optionsOk = (input: string) => {
  const p = parseAddress(input, EX);
  const keys = p.options.map((o) => o.key);
  expect(new Set(keys).size, `duplicate keys for ${input}: ${JSON.stringify(p.options)}`).toBe(keys.length);
  expect(p.options.length, `${input}: ${JSON.stringify(p.options)}`).toBeLessThanOrEqual(4);
  expect(p.options.every((o) => o.key.length > 0)).toBe(true);
  return p;
};

// ---------- parse level ----------

describe("(a) ordering when an ex-ville runs into the noise", () => {
  it("100 rue Principale Îles-Laval QC: street+hint, then half-stripped, then noisy", () => {
    expect(parseAddress("100 rue Principale Îles-Laval QC", EX).options).toEqual([
      { key: "rue principale", hint: "iles laval" },
      { key: "rue principale iles", hint: null },
      { key: "rue principale iles laval qc", hint: null },
    ]);
  });
  it("Sainte-Rose (not running into noise): the street key stays first", () => {
    expect(parseAddress("100 rue Principale Sainte-Rose QC", EX).options[0]).toEqual({ key: "rue principale sainte rose", hint: null });
  });
  for (const [s, first] of [
    ["55 boulevard Sainte-Rose QC", { key: "boulevard sainte rose", hint: null }],
    ["1500 montée Saint-François QC", { key: "montee saint francois", hint: null }],
    ["100 boulevard Chomedey Laval", { key: "boulevard chomedey", hint: null }],
    ["1, place du Souvenir", { key: "place souvenir", hint: null }],
  ] as const) {
    it(`first option unchanged: ${s}`, () => expect(parseAddress(s, EX).options[0]).toEqual(first));
  }
  it("\"1, Chomedey\" and \"1, Laval\": no street", () => {
    expect(parseAddress("1, Chomedey", EX).options).toEqual([]);
    expect(parseAddress("1, Laval", EX).options).toEqual([]);
  });
});

describe("(b) the street + \" laval\" option", () => {
  it("1 boulevard Laval QC offers boulevard laval before the fully noisy key", () => {
    const keys = parseAddress("1 boulevard Laval QC", EX).options.map((o) => o.key);
    expect(keys).toContain("boulevard laval");
    expect(keys.indexOf("boulevard laval")).toBeLessThan(keys.indexOf("boulevard laval qc"));
  });
  it("not added when it equals the noisy key (\"1 boulevard Laval\": boulevard laval once)", () => {
    expect(parseAddress("1 boulevard Laval", EX).options.filter((o) => o.key === "boulevard laval")).toHaveLength(1);
  });
  it("not added when it ends in an ex-ville (\"… Îles-Laval QC\" never gives \"rue principale iles laval\")", () => {
    expect(parseAddress("100 rue Principale Îles-Laval QC", EX).options.map((o) => o.key)).not.toContain("rue principale iles laval");
  });
  it("not added when the street key already ends in an ex-ville (\"… Sainte-Rose Laval QC\")", () => {
    expect(parseAddress("100 rue Principale Sainte-Rose Laval QC", EX).options.map((o) => o.key)).not.toContain("rue principale sainte rose laval");
  });
});

describe("Lavallée is never stripped or confused with Laval", () => {
  for (const st of ["avenue Lavallée", "rue Flore-Lavallée", "avenue Lavallee", "AVENUE LAVALLÉE"]) {
    for (const tail of TAILS) {
      const s = `10 ${st}${tail}`;
      it(s, () => {
        const p = optionsOk(s);
        expect(p.options[0].key).toBe(streetKey(st));
        expect(p.options.every((o) => o.key.includes("lavallee"))).toBe(true);
      });
    }
  }
});

describe("option bounds: every ex-ville × tail × street, and long noisy tails", () => {
  const streets = ["rue Principale", ...STREETS.map((s) => s.input), "boul. Curé-Labelle"];
  const tails = ["", " QC", " Laval", " Laval QC", " Laval (Québec) H7L 2Z9", " Québec Canada", " Laval Laval QC Québec Canada Laval QC"];
  for (const st of streets) {
    it(`${st}: ≤ 4 unique options for 14 ex-villes × ${tails.length} tails (comma and no comma)`, () => {
      for (const ev of EX) for (const t of tails) for (const sep of [" ", ", "]) optionsOk(`100 ${st}${sep}${ev}${t}`);
      for (const t of tails) optionsOk(`100 ${st}${t}`);
    });
  }
  it("long noise tails with Laval / Îles-Laval repeated", () => {
    for (const s of [
      "1 rue Principale Laval Laval QC Québec Canada Laval QC",
      "1 boulevard Laval Laval Laval Laval Laval Laval",
      "1 rue Principale Îles-Laval Laval QC Laval QC Laval",
      "1 rue Principale Îles-Laval Îles-Laval Laval QC",
      "1 Laval Laval Laval QC",
      "1 Îles-Laval Laval QC",
      "1 rue Notre-Dame-de-Laval Laval-des-Rapides Laval QC Canada",
    ])
      optionsOk(s);
  });
});

// ---------- end to end ----------

describe("end to end: the Laval streets resolve to themselves", () => {
  let od: OdStore;
  beforeAll(async () => {
    vi.stubGlobal("fetch", noDirectFetch);
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const row = (civic: string, rue: string, ev: string, x: number, y: number, alpha = "") =>
      [`${civic}${alpha}`, `"${rue}"`, `"${ev}"`, civic, alpha, rue.split(" ")[0], "", `"${rue}"`, `"${rue}, ${ev}"`, `"POINT (${x} ${y})"`].join(",");
    const extra = STREETS.map((s, i) => row(s.civic, s.rue, s.ev, 290000 + i * 100, 5050000));
    extra.push(row("524", "Boulevard Laval", "Laval-des-Rapides", 291000, 5049000, "A"));
    // Every ex-ville is in the address table, as in the real data; Rue Principale in all of them.
    EX.filter((e) => e !== "Sainte-Rose" && e !== "Sainte-Dorothée").forEach((e, i) => extra.push(row("100", "Rue Principale", e, 280000 + i * 500, 5040000)));
    ds.addresses.csv = ds.addresses.csv.replace(/\r\n$/, "") + "\r\n" + extra.join("\r\n") + "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
    vi.unstubAllGlobals();
  });
  const found = async (s: string) => {
    const r = await resolveAddress(od, s);
    if (r.status !== "found") throw new Error(`${s}: ${JSON.stringify(r)}`);
    return r;
  };

  for (const st of STREETS) {
    for (const tail of TAILS) {
      for (const sep of [" ", ", "]) {
        const s = `${st.civic}${sep}${st.input}${tail}`;
        it(`${JSON.stringify(s)} → ${st.rue}, exact`, async () => {
          const r = await found(s);
          expect(r.match.street).toBe(st.rue);
          expect(r.match.ex_ville).toBe(st.ev);
          expect(r.match.letter).toBe("");
          // ", Laval-des-Rapides" is a wrong hint for streets elsewhere: still the right street.
          expect(r.quality).toBe("exact");
        });
      }
    }
    it(`${st.rue}, ${st.ev} (own ex-ville, comma and no comma)`, async () => {
      for (const s of [`${st.civic} ${st.input}, ${st.ev}`, `${st.civic} ${st.input} ${st.ev}`, `${st.civic} ${st.input} ${st.ev} Laval QC`]) {
        const r = await found(s);
        expect(r.match.street, s).toBe(st.rue);
        expect(r.quality, s).toBe("exact");
      }
    });
  }

  describe("letter suffixes on Boulevard Laval", () => {
    for (const s of ["524A boulevard Laval", "524A boulevard Laval QC", "524A, boulevard Laval QC", "524 A boulevard Laval QC", "524a boul. Laval, Laval (Québec) H7L 2Z9", "524A bd Laval Laval-des-Rapides"]) {
      it(s, async () => {
        const r = await found(s);
        expect(r.match.street).toBe("Boulevard Laval");
        expect(r.match.letter).toBe("A");
        expect(r.quality).toBe("exact");
      });
    }
    it("524 boulevard Laval QC (no letter) → the plain 524", async () => {
      expect((await found("524 boulevard Laval QC")).match.letter).toBe("");
    });
    it("10A avenue Laval QC (no 10A) → 10, flagged nearest_civic", async () => {
      const r = await found("10A avenue Laval QC");
      expect(r.match.street).toBe("Avenue Laval");
      expect(r.quality).toBe("nearest_civic");
    });
  });

  it("10 avenue Laval QC is Avenue Laval, not Avenue Lavallée (same civic number)", async () => {
    expect((await found("10 avenue Laval QC")).match.street).toBe("Avenue Laval");
    expect((await found("10 avenue Lavallée QC")).match.street).toBe("Avenue Lavallée");
  });
  it("100 rue Principale Laval QC stays ambiguous, with no ex-ville hint applied", async () => {
    const r = await resolveAddress(od, "100 rue Principale Laval QC");
    expect(r.status).toBe("ambiguous");
    if (r.status === "ambiguous") {
      expect(r.notes).not.toContain("the ex-ville given doesn't match this address");
      expect(new Set(r.candidates.map((c) => c.ex_ville)).size).toBe(r.candidates.length);
    }
  });
  it("100 rue Principale Îles-Laval QC → the Îles-Laval one, exact", async () => {
    const r = await found("100 rue Principale Îles-Laval QC");
    expect(r.match.ex_ville).toBe("Îles-Laval");
    expect(r.quality).toBe("exact");
  });
  for (const ev of EX) {
    it(`100 rue Principale ${ev} Laval QC → ${ev}`, async () => {
      expect((await found(`100 rue Principale ${ev} Laval QC`)).match.ex_ville).toBe(ev);
    });
  }
  it("placeKey sanity", () => expect(placeKey("Îles-Laval")).toBe("iles laval"));
});

// ---------- (c) max guard ----------

describe("(c) textParts / cutAtParagraph with max < 1, NaN or a fraction", () => {
  const texts = ["", "a", "😀", "😀😀a😀", "Bonjour.  Le monde 😀 est\n\ngrand. " + "é😀 ".repeat(20), "x".repeat(37)];
  const maxes = [0, -1, NaN, 0.5, 2.7, -Infinity, 1.0000001];
  for (const max of maxes) {
    it(`textParts(·, ${max})`, () => {
      const eff = max >= 1 ? Math.floor(max) : 1;
      for (const t of texts) {
        const parts = textParts(t, max);
        expect(parts.join("")).toBe(t);
        expect(parts.length).toBeGreaterThan(0);
        for (const p of parts) {
          expect(lone(p), JSON.stringify(p)).toBe(false);
          expect(p.length).toBeLessThanOrEqual(eff + 1);
        }
        if (t) expect(parts.every((p) => p.length > 0)).toBe(true);
      }
    });
    it(`cutAtParagraph(·, ·, ${max})`, () => {
      for (const t of texts) {
        let off = 0;
        const slices: string[] = [];
        for (let guard = 0; guard <= t.length + 1; guard++) {
          const { part, next } = cutAtParagraph(t, off, max);
          const end = next ?? t.length;
          const slice = t.slice(off, end);
          expect(part).toBe(slice.trim());
          expect(lone(slice), JSON.stringify(slice)).toBe(false);
          slices.push(slice);
          if (next === null) break;
          expect(next).toBeGreaterThan(off);
          off = next;
        }
        expect(slices.join("")).toBe(t);
      }
    });
  }
});

// ---------- extra probes (pre-existing behaviour, not the latest fixes) ----------

describe("extra probes: short forms people type", () => {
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
        row("3000", "Desserte sud Laval Ouest (A-440)", "Chomedey", 290000, 5050000),
        row("12", "Rue Notre-Dame-de-Laval", "Sainte-Rose", 290100, 5050000),
        // Hypothetical (not checked against the City's CSV): a plain "Rue Notre-Dame" elsewhere.
        row("12", "Rue Notre-Dame", "Chomedey", 290200, 5050000),
        ...EX.map((e, i) => row("9", "Rue Témoin", e, 280000 + i * 500, 5040000)),
      ].join("\r\n") +
      "\r\n";
    const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses"] });
    expect(r.datasets.addresses?.ok).toBe(true);
    od = new OdStore(env.DB);
    vi.unstubAllGlobals();
  });
  it("3000 Desserte sud Laval Ouest (without \"(A-440)\") → the Desserte, at least loosely", async () => {
    const r = await resolveAddress(od, "3000 Desserte sud Laval Ouest");
    expect(r.status, JSON.stringify(r)).toBe("found");
    if (r.status === "found") expect(r.match.street).toBe("Desserte sud Laval Ouest (A-440)");
  });
  // Known limitation (accepted): with a plain "Rue Notre-Dame" at the same civic, the input
  // "rue Notre-Dame-de-Laval" is read as "Rue Notre-Dame" + trailing noise "laval", so it doesn't
  // reach the exact Sainte-Rose street. Hypothetical only: the City's address sample has Rue
  // Notre-Dame-de-Laval (Sainte-Rose) but no plain Rue Notre-Dame. `it.fails` documents it; if this
  // starts passing, the limitation is gone and this can become a plain `it`.
  it.fails("hypothetical: 12 rue Notre-Dame-de-Laval is not read as Rue Notre-Dame", async () => {
    const r = await resolveAddress(od, "12 rue Notre-Dame-de-Laval");
    expect(r.status, JSON.stringify(r)).toBe("found");
    if (r.status === "found") expect(r.match.street).toBe("Rue Notre-Dame-de-Laval");
  });
});
