// Independent tests (tester 4): Fix 1 (noise-stripping stages + trailing ex-ville) and Fix 2 (pairCut).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAddress, placeKey, resolveAddress } from "../src/address";
import { OdStore } from "../src/odstore";
import { runOpenData } from "../src/opendata";
import { textParts } from "../src/store";
import { cutAtParagraph, pairCut } from "../src/text";
import { defaultDatasets, FakeDQ } from "./opendata-fixtures";
import { makeEnv } from "./helpers";

const noDirectFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => vi.stubGlobal("fetch", noDirectFetch));
afterEach(() => vi.unstubAllGlobals());

const EX_VILLES = ["Auteuil", "Chomedey", "Duvernay", "Fabreville", "Îles-Laval", "Laval-des-Rapides", "Laval-Ouest", "Laval-sur-le-Lac", "Pont-Viau", "Saint-François", "Saint-Vincent-de-Paul", "Sainte-Dorothée", "Sainte-Rose", "Vimont"];
const TAILS = [" QC", " Laval", " Laval QC", " Laval (Québec) H7L 2Z9", " Québec"];
const FIXTURE_PLACES = ["Chomedey", "Sainte-Rose", "Sainte-Dorothée", "Saint-François", "Fabreville"];

const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// ---------- Fix 1: parseAddress ----------

describe("Fix 1: every ex-ville, no comma, every noise tail", () => {
  for (const ev of EX_VILLES) {
    for (const tail of ["", ...TAILS]) {
      const input = `100 rue Principale ${ev}${tail}`;
      it(JSON.stringify(input), () => {
        const p = parseAddress(input, EX_VILLES);
        expect(p.civic).toBe(100);
        const keys = p.options.map((o) => `${o.key}|${o.hint}`);
        expect(new Set(keys).size, `duplicates: ${keys}`).toBe(keys.length);
        expect(new Set(p.options.map((o) => o.key)).size, `duplicate keys: ${keys}`).toBe(p.options.length);
        expect(p.options).toContainEqual({ key: "rue principale", hint: placeKey(ev) });
        expect(p.options.length).toBeLessThanOrEqual(4);
      });
    }
  }
});

describe("Fix 1: option order and count", () => {
  it("Îles-Laval QC: rue principale/iles laval is among the options; noisy last", () => {
    const p = parseAddress("100 rue Principale Îles-Laval QC", EX_VILLES);
    expect(p.options).toContainEqual({ key: "rue principale", hint: "iles laval" });
    expect(p.options.at(-1)?.key).toBe("rue principale iles laval qc");
  });
  it("Îles-Laval QC: the best option (rue principale + hint) comes first", () => {
    // "rue principale iles" (a half-stripped ex-ville) is not a plausible street; the hinted
    // option is the one that should be tried first.
    const p = parseAddress("100 rue Principale Îles-Laval QC", EX_VILLES);
    expect(p.options[0]).toEqual({ key: "rue principale", hint: "iles laval" });
  });
  it("a long noisy tail does not blow up the option count", () => {
    const tail = " Laval QC Québec Canada Laval QC Ville Laval Québec Canada".repeat(5);
    const p = parseAddress(`100 rue Principale Sainte-Rose${tail}`, EX_VILLES);
    expect(p.options[0]).toEqual({ key: "rue principale sainte rose", hint: null });
    expect(p.options).toContainEqual({ key: "rue principale", hint: "sainte rose" });
    expect(p.options.length).toBeLessThanOrEqual(3);
  });
  it("a long tail of Îles-Laval repeats stays small and has no duplicates", () => {
    const p = parseAddress(`100 rue Principale${" Îles-Laval QC".repeat(6)}`, EX_VILLES);
    const keys = p.options.map((o) => o.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeLessThanOrEqual(10);
  });
  it("with a comma hint the trailing-ex-ville options are not added", () => {
    const p = parseAddress("100 rue Principale Îles-Laval QC, Chomedey", EX_VILLES);
    expect(p.options.every((o) => o.hint === "chomedey")).toBe(true);
  });
});

describe("Fix 1: streets whose name ends in an ex-ville word keep it first", () => {
  for (const [input, first] of [
    ["55 boulevard Sainte-Rose", "boulevard sainte rose"],
    ["55 boulevard Sainte-Rose QC", "boulevard sainte rose"],
    ["55 boulevard Sainte-Rose Laval QC", "boulevard sainte rose"],
    ["1500 montée Saint-François QC", "montee saint francois"],
    ["1500 montée Saint-François Laval (Québec) H7L 2Z9", "montee saint francois"],
    ["100 rue Principale Laval QC", "rue principale"],
    ["100 boulevard Chomedey Laval", "boulevard chomedey"],
  ] as const) {
    it(`${JSON.stringify(input)} → first ${first}`, () => {
      expect(parseAddress(input, EX_VILLES).options[0]).toEqual({ key: first, hint: null });
    });
  }
  // A street really named "... Laval" (Boulevard Laval / Rue de Laval): the intermediate stage
  // "boulevard laval" (after "qc" is stripped, before "laval" is) is never offered as an option.
  for (const [input, want] of [
    ["1 boulevard Laval", "boulevard laval"],
    ["1 boulevard Laval QC", "boulevard laval"],
    ["1 rue de Laval QC", "rue laval"],
    ["1 boulevard Laval (Québec) H7L 2Z9", "boulevard laval"],
  ] as const) {
    it(`${JSON.stringify(input)} offers ${want}`, () => {
      expect(parseAddress(input, EX_VILLES).options.map((o) => o.key)).toContain(want);
    });
  }
});

// (A comparison of options[0] against a pre-Fix-1 copy of src/address.ts, test/_addr_prefix1.ts,
// ran over every address-like string in the existing tests: no differences. The copy was deleted.)

describe("Fix 1 end to end: resolveAddress on the fixtures", () => {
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
        row("100", "Rue Principale", "Îles-Laval", 290000, 5050000),
        row("77", "Boulevard Laval", "Laval-des-Rapides", 291000, 5049000),
      ].join("\r\n") +
      "\r\n";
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
  for (const tail of ["", ...TAILS]) {
    it(`"100 rue Principale Îles-Laval${tail}" → the Îles-Laval one, exact`, async () => {
      const r = await found(`100 rue Principale Îles-Laval${tail}`);
      expect(r.match.ex_ville).toBe("Îles-Laval");
      expect(r.quality).toBe("exact");
    });
    it(`"100 rue Principale Sainte-Dorothée${tail}" → Sainte-Dorothée`, async () => {
      expect((await found(`100 rue Principale Sainte-Dorothée${tail}`)).match.ex_ville).toBe("Sainte-Dorothée");
    });
    it(`"55 rue Sainte-Rose${tail}" → Rue Sainte-Rose, exact`, async () => {
      const r = await found(`55 rue Sainte-Rose${tail}`);
      expect(r.match.street).toBe("Rue Sainte-Rose");
      expect(r.quality).toBe("exact");
    });
    it(`"1500 montée Saint-François${tail}" → exact`, async () => {
      const r = await found(`1500 montée Saint-François${tail}`);
      expect(r.match.street).toBe("Montée Saint-François");
      expect(r.quality).toBe("exact");
    });
    it(`"77 boulevard Laval${tail}" → Boulevard Laval, exact`, async () => {
      const r = await found(`77 boulevard Laval${tail}`);
      expect(r.match.street).toBe("Boulevard Laval");
      expect(r.quality).toBe("exact");
    });
  }
  it(`"100 rue Principale Laval QC" stays ambiguous (three ex-villes)`, async () => {
    expect((await resolveAddress(od, "100 rue Principale Laval QC")).status).toBe("ambiguous");
  });
});

// ---------- Fix 2: pairCut / textParts / cutAtParagraph ----------

const EMOJI = "😀".repeat(40);
const MIXED = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? "a😀" : i % 3 === 1 ? "é𝄞 b" : "🇨🇦.")).join("");

describe("Fix 2: pairCut", () => {
  it("never returns a position between the halves of a pair, and > from when end > from", () => {
    for (const t of [EMOJI, MIXED, "a😀", "😀a"]) {
      for (let from = 0; from < t.length; from++) {
        if (/[\uDC00-\uDFFF]/.test(t[from])) continue;
        for (let end = from + 1; end <= t.length; end++) {
          const c = pairCut(t, end, from);
          expect(c).toBeGreaterThan(from);
          expect(Math.abs(c - end)).toBeLessThanOrEqual(1);
          expect(lone(t.slice(from, c)) || lone(t.slice(c)), `${from}/${end}/${c}`).toBe(false);
        }
      }
    }
  });
});

describe("Fix 2: textParts", () => {
  for (const [name, t] of [["emoji", EMOJI], ["mixed", MIXED], ["ascii", "abcdefghij"], ["empty", ""]] as const) {
    for (let max = 1; max <= Math.max(2, t.length + 1); max++) {
      it(`${name} max=${max}`, () => {
        const parts = textParts(t, max);
        expect(parts.join("")).toBe(t);
        if (t) expect(parts.every((p) => p.length > 0)).toBe(true);
        for (const [i, p] of parts.entries()) {
          expect(lone(p), `part ${i} ${JSON.stringify(p)}`).toBe(false);
          expect(p.length).toBeLessThanOrEqual(max + 1);
          // Longer than max only when one pair alone must be kept whole.
          if (p.length > max) expect(p.length === 2 && max === 1 && /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(p)).toBe(true);
          // Not needlessly short: a non-last part could not have taken one more unit (pair-safe).
          if (i < parts.length - 1) expect(p.length >= max - 1).toBe(true);
        }
      });
    }
  }
});

describe("Fix 2: cutAtParagraph", () => {
  const walk = (t: string, max: number) => {
    const parts: { o: number; e: number; part: string }[] = [];
    let o: number | null = 0;
    for (let n = 0; o !== null && n < 10_000; n++) {
      const r = cutAtParagraph(t, o, max);
      const e = r.next ?? t.length;
      parts.push({ o, e, part: r.part });
      if (r.next !== null) expect(r.next).toBeGreaterThan(o);
      o = r.next;
    }
    expect(o).toBeNull();
    return parts;
  };
  for (const [name, t] of [["emoji", EMOJI], ["mixed", MIXED]] as const) {
    for (let max = 1; max <= t.length + 1; max++) {
      it(`${name} max=${max}: no lone surrogates, windows tile, ≤ max+1`, () => {
        const parts = walk(t, max);
        let joined = "";
        for (const { o, e, part } of parts) {
          const w = t.slice(o, e);
          joined += w;
          expect(lone(w), JSON.stringify(w)).toBe(false);
          expect(part).toBe(w.trim());
          expect(w.length).toBeLessThanOrEqual(max + 1);
          if (w.length > max) expect(max).toBe(1);
        }
        expect(joined).toBe(t);
      });
    }
  }
  it("prefers a paragraph break, then a sentence end, then a space", () => {
    const para = `${"a".repeat(60)}\n\n${"b".repeat(10)}. ${"c".repeat(5)} ${"d".repeat(40)}`;
    expect(cutAtParagraph(para, 0, 100).next).toBe(60);
    const sent = `${"a".repeat(60)}. ${"c".repeat(10)} ${"d".repeat(40)}`;
    expect(cutAtParagraph(sent, 0, 100).next).toBe(61);
    const sp = `${"a".repeat(60)} ${"d".repeat(60)}`;
    expect(cutAtParagraph(sp, 0, 100).next).toBe(60);
    // Emoji right at the cut: the break preference still wins.
    const em = `${"a".repeat(60)}\n\n${"😀".repeat(40)}`;
    expect(cutAtParagraph(em, 0, 99).next).toBe(60);
    const em2 = `${"a".repeat(60)} ${"😀".repeat(40)}`;
    expect(cutAtParagraph(em2, 0, 99).next).toBe(60);
    // No break within the window: cut lands before the pair (99 → 98), not inside.
    const em3 = "😀".repeat(80);
    expect(cutAtParagraph(em3, 0, 99).next).toBe(98);
  });
});
