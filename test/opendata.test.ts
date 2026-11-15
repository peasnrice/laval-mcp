// Independent tests: open-data importer and the 5 address tools (plan: phase1-address-tools.md).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENDATA_CRON } from "../src/config";
import { runCrawl } from "../src/crawler";
import worker from "../src/index";
import { OdStore } from "../src/odstore";
import { assertAllowedUrl, parsePermitAddress, permitFromRecord, roadworkFromRecord, runOpenData, safeFetch } from "../src/opendata";
import { Store } from "../src/store";
import { FakeSite, makeEnv } from "./helpers";
import { CH, csvUrl, defaultDatasets, FakeDQ, isoDaysAgo, PKG, SD, SR, usDate } from "./opendata-fixtures";

const directFetch = vi.fn(async (input: unknown) => {
  throw new Error(`direct fetch attempted: ${String(input)}`);
});
beforeEach(() => {
  directFetch.mockClear();
  vi.stubGlobal("fetch", directFetch);
});
afterEach(() => vi.unstubAllGlobals());

const rowsOf = (env: any, sql: string, ...args: any[]) => (env.DB as any).raw.prepare(sql).all(...args) as any[];
const versions = (env: any, table: string, extra = "") => rowsOf(env, `SELECT DISTINCT version FROM ${table} ${extra}`).map((r) => r.version);

// ---------- host allow-list ----------

describe("importer: host allow-list", () => {
  it("only https://www.donneesquebec.ca/ is allowed", () => {
    expect(assertAllowedUrl("https://www.donneesquebec.ca/recherche/api/3/action/package_show?id=x").hostname).toBe("www.donneesquebec.ca");
    for (const bad of [
      "https://www.laval.ca/x.csv",
      "https://laval.ca/x.csv",
      "http://www.donneesquebec.ca/x.csv",
      "https://donneesquebec.ca/x.csv",
      "https://www.donneesquebec.ca.evil.example/x.csv",
      "https://evil.example/www.donneesquebec.ca/x.csv",
      "https://www.donneesquebec.ca:8443/x.csv",
      "https://user:pw@www.donneesquebec.ca/x.csv",
      "https://api.brightdata.com/request",
      "not a url",
    ]) {
      expect(() => assertAllowedUrl(bad), bad).toThrow();
    }
  });

  it("refuses a redirect to laval.ca (or any other host) without following it", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
      calls.push(url);
      return new Response(null, { status: 302, headers: { Location: "https://www.laval.ca/wp-content/uploads/x.csv" } });
    };
    await expect(safeFetch(fetcher, "https://www.donneesquebec.ca/a.csv", { timeoutMs: 1000 })).rejects.toMatchObject({ name: "HostNotAllowedError" });
    expect(calls).toEqual(["https://www.donneesquebec.ca/a.csv"]);
    // Relative redirect on the same host is followed.
    const hops: string[] = [];
    const f2 = async (url: string) => {
      hops.push(url);
      return hops.length === 1 ? new Response(null, { status: 301, headers: { Location: "/b.csv" } }) : new Response("ok");
    };
    expect((await safeFetch(f2, "https://www.donneesquebec.ca/a.csv", { timeoutMs: 1000 })).status).toBe(200);
    expect(hops).toEqual(["https://www.donneesquebec.ca/a.csv", "https://www.donneesquebec.ca/b.csv"]);
    // A client that followed redirects on its own and ended elsewhere is refused too.
    const f3 = async () => {
      const r = new Response("x");
      Object.defineProperty(r, "url", { value: "https://www.laval.ca/x.csv" });
      return r;
    };
    await expect(safeFetch(f3, "https://www.donneesquebec.ca/a.csv", { timeoutMs: 1000 })).rejects.toMatchObject({ name: "HostNotAllowedError" });
    // Redirect loops end.
    const f4 = async () => new Response(null, { status: 302, headers: { Location: "https://www.donneesquebec.ca/loop" } });
    await expect(safeFetch(f4, "https://www.donneesquebec.ca/loop", { timeoutMs: 1000 })).rejects.toThrow();
  });

  it("a package whose CSV resource is on laval.ca is refused; a CSV that redirects to laval.ca is refused; others still load", async () => {
    const { env } = makeEnv();
    const ds = defaultDatasets();
    ds.districts.url = "https://www.laval.ca/wp-content/uploads/districts.csv";
    ds.zoning.download = () => new Response(null, { status: 302, headers: { Location: "https://www.laval.ca/zonage.csv" } });
    const dq = new FakeDQ(ds); // FakeDQ throws if asked for any other host
    const r = await runOpenData(env, { fetch: dq.fetch });
    expect(r.datasets.districts).toMatchObject({ ok: false, error: "HostNotAllowedError" });
    expect(r.datasets.zoning).toMatchObject({ ok: false, error: "HostNotAllowedError" });
    expect(r.datasets.addresses?.ok).toBe(true);
    expect(r.datasets.sectors?.ok).toBe(true);
    expect(dq.calls.every((u) => new URL(u).hostname === "www.donneesquebec.ca")).toBe(true);
    expect(directFetch).not.toHaveBeenCalled();
  });
});

// ---------- importer behaviour ----------

describe("importer: runs", () => {
  it("loads all eight datasets via the injected fetcher only (global fetch never used), then skips unchanged ones", async () => {
    const { env } = makeEnv();
    const dq = new FakeDQ();
    dq.chunk = 37; // chunk boundaries everywhere (inside quotes, CRLF, UTF-8 sequences)
    const r1 = await runOpenData(env, { fetch: dq.fetch });
    expect(directFetch).not.toHaveBeenCalled();
    for (const k of Object.keys(PKG)) expect((r1.datasets as any)[k], k).toMatchObject({ ok: true });
    expect(rowsOf(env, "SELECT COUNT(*) AS n FROM od_addresses")[0].n).toBe(16);
    expect(rowsOf(env, "SELECT COUNT(*) AS n FROM od_polygons WHERE layer = 'district'")[0].n).toBe(3);
    // Multi-line quoted WKT survived the chunked parse.
    const ilot = rowsOf(env, "SELECT wkt FROM od_polygons WHERE id = '11'")[0];
    expect(ilot.wkt).toMatch(/^MULTIPOLYGON/);
    const sector = rowsOf(env, "SELECT attrs FROM od_polygons WHERE layer = 'sector' AND id = '6'")[0];
    expect(JSON.parse(sector.attrs).name).toBe("Vimont, Auteuil");

    const downloads = (calls: string[]) => calls.filter((u) => u.endsWith(".csv"));
    expect(downloads(dq.calls).length).toBe(8);
    dq.calls = [];
    const r2 = await runOpenData(env, { fetch: dq.fetch });
    for (const k of Object.keys(PKG)) expect((r2.datasets as any)[k], k).toMatchObject({ ok: true, skipped: "unchanged" });
    expect(downloads(dq.calls)).toEqual([]);
    expect(dq.calls.length).toBe(8); // package_show only

    // force=true reloads.
    const r3 = await runOpenData(env, { fetch: dq.fetch, force: true, datasets: ["sectors"] });
    expect(r3.datasets.sectors?.skipped).toBeUndefined();
    expect(Object.keys(r3.datasets)).toEqual(["sectors"]);
  });

  it("one dataset failing (API 500, network error mid-download, bad columns) doesn't block the others; status is recorded", async () => {
    const { env } = makeEnv();
    const ds = defaultDatasets();
    ds.districts.apiStatus = 500;
    ds.sectors.csv = "﻿FOO,BAR\r\n1,2\r\n";
    const dq = new FakeDQ(ds);
    dq.chunk = 200;
    dq.streamOpts.roadwork = { failAfter: 2 };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOpenData(env, { fetch: dq.fetch });
    err.mockRestore();
    expect(r.datasets.districts).toMatchObject({ ok: false, error: "HttpStatusError" });
    expect(r.datasets.sectors).toMatchObject({ ok: false, error: "SchemaError" });
    expect(r.datasets.roadwork?.ok).toBe(false);
    for (const k of ["addresses", "zoning", "permits"] as const) expect(r.datasets[k]?.ok, k).toBe(true);
    const od = new OdStore(env.DB);
    expect(await od.status("districts")).toMatchObject({ ok: false, error: "HttpStatusError" });
    expect(await od.state("districts")).toBeNull();
    expect(rowsOf(env, "SELECT COUNT(*) AS n FROM od_roadwork")[0].n).toBe(0); // partial rows cleaned
    // Next run: the failed ones load, the others are unchanged.
    const dq2 = new FakeDQ(defaultDatasets());
    const r2 = await runOpenData(env, { fetch: dq2.fetch });
    expect(r2.datasets.districts).toMatchObject({ ok: true });
    expect(r2.datasets.roadwork).toMatchObject({ ok: true });
    expect(r2.datasets.addresses?.skipped).toBe("unchanged");
    // The lock is free again.
    expect(await new Store(env.DB).acquireLock("opendata", 1000)).toBe(true);
  });

  it("versioned swap: while a new version loads, queries see the old one; afterwards the old version is gone", async () => {
    const { env } = makeEnv();
    const now = new Date();
    const ds = defaultDatasets(now);
    const dq = new FakeDQ(ds);
    await runOpenData(env, { fetch: dq.fetch, datasets: ["addresses", "roadwork"] });
    const od = new OdStore(env.DB);
    const v1 = (await od.state("roadwork"))!.version;
    const near = async () => (await od.roadworkNear((await od.state("roadwork"))!.version, CH, 500, { today: now.toISOString().slice(0, 10), now: now.toISOString().slice(0, 19), includePlanned: true })).rows.map((r) => r.location);
    const before = await near();
    expect(before.length).toBeGreaterThan(0);

    // New version: 250 rows (more than one D1 batch), stream paused half-way.
    const many = Array.from({ length: 250 }, (_, i) => `Entrave,Existant,${usDate(-1, now)},${usDate(5, now)},,,Non,Normale,Oui,Partielle,Ville,"NEW ${i}","POINT (${CH[0] + 5} ${CH[1] + 5})"`);
    ds.roadwork.csv = "﻿TYPE,STATUT,DATE_DEBUT,DATE_FIN,REMARQUE,NATURE_TRAVAUX,ALERTE511,CIRCULATION,PUBLIQUE,ENTRAVE,RESPONSABLE,LOCALISATION,WKT\r\n" + many.join("\r\n") + "\r\n";
    ds.roadwork.modified = "2099-01-01T00:00:00";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    dq.chunk = 100;
    dq.streamOpts.roadwork = { pauseAfter: 200, pause: gate };
    const running = runOpenData(env, { fetch: dq.fetch, datasets: ["roadwork"] });
    // Wait until some rows of the new version are in the table.
    for (let i = 0; i < 200 && versions(env, "od_roadwork").length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(versions(env, "od_roadwork").length).toBe(2); // half-loaded new version present…
    expect((await od.state("roadwork"))!.version).toBe(v1); // …but not active
    expect(await near()).toEqual(before); // queries see only the old version
    const c = await connectWith(env, "modern");
    const t: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", response_format: "json" } });
    expect(t.structuredContent.results.some((x: any) => /^NEW /.test(x.location))).toBe(false);
    await c.close();
    release();
    const r = await running;
    expect(r.datasets.roadwork?.ok).toBe(true);
    const v2 = (await od.state("roadwork"))!.version;
    expect(v2).toBeGreaterThan(v1);
    expect(versions(env, "od_roadwork")).toEqual([v2]); // old version removed
    expect((await near()).every((l) => /^NEW /.test(l!))).toBe(true);
    expect(rowsOf(env, "SELECT COUNT(*) AS n FROM od_roadwork")[0].n).toBe(250);
  });

  it("a new address version: old addresses and streets removed; permits re-geocoded against it", async () => {
    const { env } = makeEnv();
    const ds = defaultDatasets();
    const dq = new FakeDQ(ds);
    await runOpenData(env, { fetch: dq.fetch, datasets: ["addresses", "permits"] });
    ds.addresses.modified = "2099-01-01T00:00:00";
    ds.addresses.csv = ds.addresses.csv.replace(/POINT  \( 285689\.64500000 5045755\.93800000\)/, "POINT  ( 285700.00000000 5045760.00000000)");
    const r = await runOpenData(env, { fetch: dq.fetch, datasets: ["addresses", "permits"] });
    expect(r.datasets.addresses?.skipped).toBeUndefined();
    expect(r.datasets.permits?.skipped).toBeUndefined(); // re-geocoded
    const od = new OdStore(env.DB);
    expect(versions(env, "od_addresses")).toEqual([(await od.state("addresses"))!.version]);
    expect(versions(env, "od_streets")).toEqual([(await od.state("addresses"))!.version]);
    expect(versions(env, "od_permits")).toEqual([(await od.state("permits"))!.version]);
    const p1 = rowsOf(env, "SELECT x, y FROM od_permits WHERE permit_no = 'PN-P1'")[0];
    expect([p1.x, p1.y]).toEqual([285700, 5045760]);
  });

  it("logs only error names (no data, no URLs)", async () => {
    const { env } = makeEnv();
    const ds = defaultDatasets();
    ds.districts.apiStatus = 503;
    ds.zoning.download = () => new Response(null, { status: 302, headers: { Location: "https://www.laval.ca/secret-path.csv" } });
    const logs: string[] = [];
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: any[]) => void logs.push(a.map(String).join(" "))));
    await runOpenData(env, { fetch: new FakeDQ(ds).fetch });
    spies.forEach((s) => s.mockRestore());
    const all = logs.join("\n");
    expect(all).not.toMatch(/Souvenir|Curé|Principale|secret-path|laval\.ca|donneesquebec|POINT|POLYGON/);
  });
});

// ---------- row conversion ----------

describe("importer: roadwork and permit filters", () => {
  const rec = (over: Record<string, string>) => ({
    TYPE: "Entrave", STATUT: "Existant", DATE_DEBUT: "11/01/2026 00:00:00", DATE_FIN: "11/30/2026 00:00:00", REMARQUE: "", NATURE_TRAVAUX: "", ALERTE511: "Non",
    CIRCULATION: "Normale", PUBLIQUE: "Oui", ENTRAVE: "Partielle", RESPONSABLE: "Ville", LOCALISATION: "Boul. X", WKT: "POINT (285000 5045000)", ...over,
  });
  it("drops 'Abandonné' (any case/accents) and rows ended before the cutoff; keeps open-ended and recent ones", () => {
    const cutoff = "2026-11-08";
    expect(roadworkFromRecord(rec({}), cutoff)).not.toBeNull();
    expect(roadworkFromRecord(rec({ STATUT: "Abandonné" }), cutoff)).toBeNull();
    expect(roadworkFromRecord(rec({ STATUT: "ABANDONNE" }), cutoff)).toBeNull();
    expect(roadworkFromRecord(rec({ DATE_FIN: "11/07/2026 23:59:00" }), cutoff)).toBeNull();
    expect(roadworkFromRecord(rec({ DATE_FIN: "11/08/2026 00:00:00" }), cutoff)).not.toBeNull();
    expect(roadworkFromRecord(rec({ DATE_FIN: "" }), cutoff)).not.toBeNull();
    expect(roadworkFromRecord(rec({ DATE_DEBUT: "06/14/2017 00:00:00", DATE_FIN: "06/15/2017 00:00:00" }), cutoff)).toBeNull();
    expect(roadworkFromRecord(rec({ WKT: "" }), cutoff)).toBeNull();
    const r = roadworkFromRecord(rec({}), cutoff)!;
    expect(r.starts).toBe("2026-11-01T00:00:00");
    expect(r.ends).toBe("2026-11-30T00:00:00");
  });

  it("the import keeps the right roadwork rows (7-day window, abandoned dropped)", async () => {
    const { env } = makeEnv();
    await runOpenData(env, { fetch: new FakeDQ().fetch, datasets: ["roadwork"] });
    const locs = rowsOf(env, "SELECT location FROM od_roadwork").map((r) => r.location).sort();
    expect(locs).toEqual(["R1 current 50m", "R2 current 400m", "R3 far 1000m", "R6 ended 3 days ago", "R7 planned 100m", "R8 multiline 200m"].sort());
  });

  it("permits: since 2016-01-01 only; address parsed with letter and ex-ville code", () => {
    const base = { NO_PERMIS: "X", TYPE_PERMIS: "PN", TYPE_PERMIS_DESCR: "d", CATEGORIE_BATIMENT: "", TYPE_BATIMENT: "", STRUCTURE: "", COUT_PERMIS: "557.00", NOMBRE_ETAGES: "", NOMBRE_LOGEMENTS: "", SUP_CA: "", LOTS: "1 594 771", ENTREPRENEUR: "", ADRESSE: "209A Boulevard Curé-Labelle (RO)", EXVILLE_CODE: "RO", EXVILLE_DESCR: "Sainte-Rose", OCCUPATION_DEBUT: "", OCCUPATION_FIN: "", ADRESSE_DETAILS: "" };
    expect(permitFromRecord({ ...base, DATE_EMISSION: "2015-12-31" }, "2016-01-01")).toBeNull();
    expect(permitFromRecord({ ...base, DATE_EMISSION: "2016-01-01" }, "2016-01-01")).not.toBeNull();
    expect(permitFromRecord({ ...base, DATE_EMISSION: "" }, "2016-01-01")).toBeNull();
    expect(JSON.stringify(permitFromRecord({ ...base, DATE_EMISSION: "2020-01-01" }, "2016-01-01"))).not.toContain("1 594 771"); // LOTS not kept
    expect(parsePermitAddress("209A Boulevard Curé-Labelle (RO)")).toMatchObject({ civic: 209, letter: "A", code: "RO" });
    expect(parsePermitAddress("1306 Rue Patrick (DO)")).toMatchObject({ civic: 1306, letter: "", code: "DO" });
  });

  it("the import geocodes permits against the addresses (null when no match), and drops pre-2016 ones", async () => {
    const { env } = makeEnv();
    const r = await runOpenData(env, { fetch: new FakeDQ().fetch, datasets: ["addresses", "permits"] });
    expect(r.datasets.permits?.ok).toBe(true);
    const by = Object.fromEntries(rowsOf(env, "SELECT permit_no, x, y, issued FROM od_permits").map((p) => [p.permit_no, p]));
    expect(by["PN-P4"]).toBeUndefined(); // 2015
    expect(by["PN-P10"]).toBeUndefined(); // 2015-12-31
    expect(by["PN-P9"]).toBeDefined(); // 2016-01-01
    expect([by["PN-P1"].x, by["PN-P1"].y]).toEqual(CH);
    expect([by["PN-P6"].x, by["PN-P6"].y]).toEqual([SR[0] + 5, SR[1]]); // 209A, not 209
    expect(by["PN-P8"].x).toBeNull(); // unknown street
    const st = await new OdStore(env.DB).state("permits");
    expect(st?.geocoded).toBe(rowsOf(env, "SELECT COUNT(*) AS n FROM od_permits WHERE x IS NOT NULL")[0].n);
  });

  it("a permit is not placed at the same street number in a different ex-ville", async () => {
    // "1306 Rue Patrick (DO)" (Sainte-Dorothée): the only 1306 Rue Patrick in the address list is in Fabreville.
    // BUG: src/opendata.ts:323-326 only *prefers* the same ex-ville (ORDER BY), so it falls back to another ex-ville.
    const { env } = makeEnv();
    await runOpenData(env, { fetch: new FakeDQ().fetch, datasets: ["addresses", "permits"] });
    const p7 = rowsOf(env, "SELECT x, y FROM od_permits WHERE permit_no = 'PN-P7'")[0];
    expect(p7.x).toBeNull();
  });

  describe("permit geocoding: ex-ville rules (fix for PERMIT_SQL)", () => {
    // Synthetic rows on top of the default fixtures: a 100A Rue Principale exists only in Sainte-Dorothée.
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const addrRow = (civic: string, alpha: string, rue: string, ev: string, x: number, y: number) =>
      [`${civic}${alpha}`, q(rue), q(ev), civic, alpha, rue.split(" ")[0], "", q(rue), q(`${rue}, ${ev}`), `"POINT (${x} ${y})"`].join(",");
    const permitRow = (no: string, adresse: string, code: string, ev: string) =>
      [q(no), q("PN"), q("Permis de construction - nouvelle"), q("Bâtiment - H"), q("Habitation"), isoDaysAgo(30), q("isolée"), "557.00", "2", "1", "114.17",
        q("1 594 771"), q("CONSTRUCTION EXEMPLE INC."), q(adresse), q(code), q(ev), "", "", q("")].join(",");
    const PERMITS: [string, string, string, string, [number, number] | null][] = [
      // No ex-ville, number + street exist in exactly one ex-ville: placed.
      ["PN-Q1", "18 Rue Bonaparte", "", "", [SR[0] + 800, SR[1]]],
      // No ex-ville, the same number + street in two ex-villes: not placed.
      ["PN-Q2", "100 Rue Principale", "", "", null],
      // No ex-ville, unique ex-ville, the letter still picks the A.
      ["PN-Q3", "209A Boulevard Curé-Labelle", "", "", [SR[0] + 5, SR[1]]],
      // With an ex-ville, the letter is preferred within that ex-ville only.
      ["PN-Q4", "100A Rue Principale (DO)", "DO", "Sainte-Dorothée", [SD[0] + 150, SD[1] + 100]],
      ["PN-Q5", "100 Rue Principale (DO)", "DO", "Sainte-Dorothée", [SD[0] + 100, SD[1] + 100]],
      // No 100A in Sainte-Rose: its plain 100, never Sainte-Dorothée's 100A.
      ["PN-Q6", "100A Rue Principale (RO)", "RO", "Sainte-Rose", [SR[0] + 500, SR[1] + 500]],
      // No ex-ville and two ex-villes have civic 100 (one with a 100A): not placed.
      ["PN-Q7", "100A Rue Principale", "", "", null],
      // A blank (whitespace) ex-ville counts as none.
      ["PN-Q8", "1 Place du Souvenir", "", "   ", CH],
      // An ex-ville with no such address: not placed, even though it exists elsewhere.
      ["PN-Q9", "18 Rue Bonaparte (DO)", "DO", "Sainte-Dorothée", null],
      ["PN-Q10", "209A Boulevard Curé-Labelle (CH)", "CH", "Chomedey", null],
    ];
    it("places each permit by the ex-ville rules and the letter preference", async () => {
      const ds = defaultDatasets();
      ds.addresses.csv = ds.addresses.csv.replace(/\r\n$/, "") + "\r\n" + addrRow("100", "A", "Rue Principale", "Sainte-Dorothée", SD[0] + 150, SD[1] + 100) + "\r\n";
      ds.permits.csv = ds.permits.csv.replace(/\r\n$/, "") + "\r\n" + PERMITS.map(([no, a, c, ev]) => permitRow(no, a, c, ev)).join("\r\n") + "\r\n";
      const { env } = makeEnv();
      const r = await runOpenData(env, { fetch: new FakeDQ(ds).fetch, datasets: ["addresses", "permits"] });
      expect(r.datasets.addresses?.ok).toBe(true);
      expect(r.datasets.permits?.ok).toBe(true);
      const by = Object.fromEntries(rowsOf(env, "SELECT permit_no, x, y FROM od_permits").map((p) => [p.permit_no, p]));
      for (const [no, , , , want] of PERMITS) {
        expect(by[no], no).toBeDefined();
        expect(by[no].x === null ? null : [by[no].x, by[no].y], no).toEqual(want);
      }
      // The defaults are unchanged by the extra rows.
      expect([by["PN-P1"].x, by["PN-P1"].y]).toEqual(CH);
      expect([by["PN-P6"].x, by["PN-P6"].y]).toEqual([SR[0] + 5, SR[1]]);
      expect(by["PN-P7"].x).toBeNull();
      const st = await new OdStore(env.DB).state("permits");
      expect(st?.geocoded).toBe(rowsOf(env, "SELECT COUNT(*) AS n FROM od_permits WHERE x IS NOT NULL")[0].n);
    });
  });
});

// ---------- schedule ----------

describe("schedule: the importer runs only on its own cron, with no Bright Data", () => {
  const wrangler = readFileSync(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
  it("wrangler.jsonc has the 0 8 * * * cron and it matches OPENDATA_CRON", () => {
    const crons = JSON.parse(/"crons"\s*:\s*(\[[^\]]*\])/.exec(wrangler)![1]);
    expect(crons).toContain("0 8 * * *");
    expect(OPENDATA_CRON).toBe("0 8 * * *");
    expect(new Set(crons).size).toBe(crons.length);
  });

  async function scheduled(env: any, cron: string) {
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({ cron, scheduledTime: Date.now() } as any, env, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as any);
    await Promise.allSettled(waits);
  }

  it("the open-data cron contacts only www.donneesquebec.ca and never starts a crawl", async () => {
    const { env } = makeEnv();
    const urls: string[] = [];
    const dq = new FakeDQ();
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const u = typeof input === "string" ? input : input.url;
      urls.push(u);
      if (new URL(u).hostname !== "www.donneesquebec.ca") throw new Error("forbidden host");
      return dq.fetch(u, init);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await scheduled(env, "0 8 * * *");
    log.mockRestore();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => new URL(u).hostname === "www.donneesquebec.ca")).toBe(true);
    expect(await new Store(env.DB).lastRuns(5)).toEqual([]); // no crawl run
    expect(await new Store(env.DB).getMeta("od_last_run")).not.toBeNull();
    expect((await new OdStore(env.DB).state("addresses"))?.rows).toBe(16);
  });

  for (const cron of ["0 9 * * *", "30 * * * *"]) {
    it(`the crawl cron ${cron} never runs the importer`, async () => {
      const { env } = makeEnv();
      const urls: string[] = [];
      vi.stubGlobal("fetch", async (input: any) => {
        urls.push(typeof input === "string" ? input : input.url);
        throw new Error("no network in tests");
      });
      const quiet = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
      await scheduled(env, cron);
      quiet.forEach((s) => s.mockRestore());
      expect(urls.some((u) => u.includes("donneesquebec"))).toBe(false);
      expect(await new Store(env.DB).getMeta("od_last_run")).toBeNull();
    });
  }

  it("POST /admin/opendata needs ADMIN_TOKEN, validates dataset names", async () => {
    const { env } = makeEnv();
    const call = (q: string, auth?: string, method = "POST") => worker.fetch(new Request(`https://x.example/admin/opendata${q}`, { method, headers: auth ? { Authorization: auth } : {} }), env, {} as any);
    expect((await call("")).status).toBe(401);
    expect((await call("", "Bearer nope")).status).toBe(401);
    expect((await call("", "Bearer secret", "GET")).status).toBe(405);
    expect((await call("?dataset=addresses,bogus", "Bearer secret")).status).toBe(400);
    expect(directFetch).not.toHaveBeenCalled();
  });
});

// ---------- tools ----------

const ORIGIN = "https://od.example.workers.dev";
const callWorker = (env: any) => (input: any, init?: any) => worker.fetch(new Request(input, init), env, { waitUntil() {}, passThroughOnException() {} } as any);
async function connectWith(env: any, era: "legacy" | "modern") {
  const client = new Client({ name: "t", version: "1.0.0" }, { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: callWorker(env) as any }));
  return client;
}
const textOf = (r: any) => r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const SOURCE_RE = /Source: Ville de Laval, Données Québec \(CC-BY 4\.0\), .+, updated (\d{4}-\d{2}-\d{2}|date unknown)/;

describe("address tools: data not loaded", () => {
  for (const era of ["legacy", "modern"] as const) {
    it(`each tool answers with a clear message before the import (${era})`, async () => {
      const { env } = makeEnv();
      const c = await connectWith(env, era);
      const calls: [string, any][] = [
        ["laval_resolve_address", { address: "1 place du Souvenir" }],
        ["laval_get_councillor", { address: "1 place du Souvenir" }],
        ["laval_get_councillor", { district: 12 }],
        ["laval_get_zoning", { address: "1 place du Souvenir" }],
        ["laval_get_roadwork", { address: "1 place du Souvenir" }],
        ["laval_list_permits_near", { address: "1 place du Souvenir" }],
      ];
      for (const [name, args] of calls) {
        const r: any = await c.callTool({ name, arguments: args });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toMatch(/isn't loaded into this service yet/);
      }
      await c.close();
    });
  }
});

describe("address tools", () => {
  let env: any;
  const logs: string[] = [];
  let spies: any[] = [];
  const NOW = new Date();

  beforeAll(async () => {
    vi.stubGlobal("fetch", directFetch);
    env = makeEnv().env;
    // Some indexed by-laws for laval_get_zoning's search.
    const site = new FakeSite();
    for (let i = 0; i < 5; i++) {
      const r = await runCrawl(env, { trigger: "admin", fetcher: site, maxIndex: 100 });
      if (!r.pending_left) break;
    }
    const r = await runOpenData(env, { fetch: new FakeDQ(defaultDatasets(NOW, { permitsExtra: 60 })).fetch });
    for (const k of Object.keys(PKG)) expect((r.datasets as any)[k].ok, k).toBe(true);
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    spies = (["log", "error", "warn", "info", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: any[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x) ?? String(x))).join(" "))),
    );
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));
  afterAll(() => {
    // Addresses are tool arguments: never logged, by any tool, in any test of this block.
    expect(logs.join("\n")).not.toMatch(/Souvenir|Curé|Principale|Bonaparte|Inexistante|souvenir/i);
  });

  for (const era of ["legacy", "modern"] as const) {
    describe(`${era} era`, () => {
      it("lists the 5 address tools, read-only, strict input", async () => {
        const c = await connectWith(env, era);
        const { tools } = await c.listTools();
        const names = ["laval_resolve_address", "laval_get_councillor", "laval_get_zoning", "laval_get_roadwork", "laval_list_permits_near"];
        for (const n of names) {
          const t = tools.find((x) => x.name === n)!;
          expect(t, n).toBeDefined();
          expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
          expect((t.inputSchema as any).additionalProperties).toBe(false);
        }
        const bad: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "1 place du Souvenir", foo: 1 } }).catch((e) => ({ isError: true, e }));
        expect(bad.isError).toBe(true);
        await c.close();
      });

      it("laval_resolve_address: district, councillor, sector, zone, MTM8 coordinates, lot note, attribution", async () => {
        const c = await connectWith(env, era);
        const j: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "1 pl. du Souvenir, Laval QC", response_format: "json" } });
        expect(j.isError).toBeFalsy();
        const s = j.structuredContent;
        expect(s).toMatchObject({
          status: "found",
          address: { ex_ville: "Chomedey" },
          match: "exact",
          district: { number: "10", name: "Souvenir-Test", councillor: "Jeanne Exemple" },
          planning_sector: { number: "3", name: "Chomedey" },
          zone: { code: "T5.2-5807", type_milieu: "T5.2" },
          coordinates: { x: CH[0], y: CH[1] },
        });
        expect(s.lot_note).toMatch(/lot/i);
        expect(s.sources.map((x: any) => x.version_date)).toEqual(expect.arrayContaining(["2025-08-19", "2026-05-01", "2025-04-01", "2026-10-02"]));
        expect(s.sources.every((x: any) => x.licence === "CC-BY 4.0" && x.url.startsWith("https://www.donneesquebec.ca/"))).toBe(true);
        const m: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "1 place du Souvenir" } });
        const t = textOf(m);
        expect(t).toContain("Souvenir-Test");
        expect(t).toContain("T5.2-5807");
        expect(t).toMatch(/285689\.6, 5045755\.9/);
        expect(t).toMatch(/lot \(cadastre\) number isn't in/);
        const last = t.trim().split("\n").pop()!;
        expect(last).toMatch(SOURCE_RE);
        expect(t).toContain("Géolocalisation des adresses, updated 2025-08-19");
        await c.close();
      });

      it("laval_resolve_address: a point in a district's hole falls in the multipolygon district", async () => {
        const c = await connectWith(env, era);
        const j: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "400 rue Far", response_format: "json" } });
        expect(j.structuredContent.district).toMatchObject({ number: "11", name: "Îlot-Rose" });
        const k: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "209A boul. Curé-Labelle, Sainte-Rose", response_format: "json" } });
        expect(k.structuredContent).toMatchObject({ address: { letter: "A" }, district: { number: "11" }, zone: { code: "T4.1-4101" }, planning_sector: { number: "6", name: "Vimont, Auteuil" } });
        await c.close();
      });

      it("laval_resolve_address: ambiguous street returns candidates; unknown street says so", async () => {
        const c = await connectWith(env, era);
        const a: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "100 rue Principale", response_format: "json" } });
        expect(a.structuredContent.status).toBe("ambiguous");
        expect(a.structuredContent.candidates.map((x: any) => x.ex_ville).sort()).toEqual(["Sainte-Dorothée", "Sainte-Rose"]);
        const am: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "100 rue Principale" } });
        expect(textOf(am)).toMatch(/Several addresses match/);
        expect(textOf(am)).toContain("Sainte-Dorothée");
        expect(textOf(am)).toMatch(SOURCE_RE);
        const n: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "12 rue Totalement Inexistante" } });
        expect(n.isError).toBeFalsy();
        expect(n.structuredContent).toMatchObject({ status: "not_found", address: null });
        expect(textOf(n)).toMatch(/No match in the City's address list/);
        const approx: any = await c.callTool({ name: "laval_resolve_address", arguments: { address: "22 rue Bonaparte", response_format: "json" } });
        expect(approx.structuredContent.match).toBe("nearest_civic");
        await c.close();
      });

      it("laval_get_councillor: by address, by number, by name; exactly one input", async () => {
        const c = await connectWith(env, era);
        const a: any = await c.callTool({ name: "laval_get_councillor", arguments: { address: "1 place du Souvenir", response_format: "json" } });
        expect(a.structuredContent).toMatchObject({ district: { number: "10", name: "Souvenir-Test" }, councillor: "Jeanne Exemple", phone: "450 978-0000 #1010", email: "j.exemple@laval.ca" });
        const n: any = await c.callTool({ name: "laval_get_councillor", arguments: { district: 12 } });
        expect(textOf(n)).toContain("Marie Modèle");
        expect(textOf(n).trim().split("\n").pop()).toMatch(SOURCE_RE);
        const s: any = await c.callTool({ name: "laval_get_councillor", arguments: { district: "ilot rose", response_format: "json" } });
        expect(s.structuredContent.councillor).toBe("Paul Témoin");
        const both: any = await c.callTool({ name: "laval_get_councillor", arguments: { district: 10, address: "1 place du Souvenir" } });
        expect(both.isError).toBe(true);
        const none: any = await c.callTool({ name: "laval_get_councillor", arguments: {} });
        expect(none.isError).toBe(true);
        const amb: any = await c.callTool({ name: "laval_get_councillor", arguments: { address: "100 rue Principale" } });
        expect(amb.isError).toBeFalsy();
        expect(amb.structuredContent).toMatchObject({ status: "ambiguous", district: null, councillor: null });
        expect(textOf(amb)).toMatch(/Several addresses match/);
        await c.close();
      });

      it("laval_get_zoning: zone, type, flags, by-law hits, not-legal-advice note", async () => {
        const c = await connectWith(env, era);
        const j: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: "1 place du Souvenir", response_format: "json" } });
        expect(j.isError).toBeFalsy();
        const s = j.structuredContent;
        expect(s).toMatchObject({ zone: { code: "T5.2-5807", number: "5807", type_milieu: "T5.2" } });
        expect(s.flags.map((f: any) => f.field).sort()).toEqual(["PI_CV", "PI_TER_PAT"]);
        expect(s.flags.find((f: any) => f.field === "PI_TER_PAT").name).toBe("Vieux-Souvenir");
        expect(s.bylaw_documents.length).toBeGreaterThan(0);
        expect(s.bylaw_documents.length).toBeLessThanOrEqual(3);
        expect(s.bylaw_documents.every((d: any) => d.kind === "by_law")).toBe(true);
        expect(s.disclaimer).toMatch(/not legal advice/);
        expect(s.disclaimer).toMatch(/Code de l'urbanisme/);
        const m: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: "1 place du Souvenir" } });
        const t = textOf(m);
        expect(t).toMatch(/centre-ville/);
        expect(t).toMatch(/heritage territory.*Vieux-Souvenir/);
        expect(t).toMatch(/By-law documents to read/);
        expect(t).toMatch(/not legal advice/);
        expect(t).toMatch(/setbacks, height and lot coverage/);
        expect(t.trim().split("\n").pop()).toMatch(SOURCE_RE);
        expect(t).toContain("CDU - Types de milieux, updated 2026-10-02");
        const other: any = await c.callTool({ name: "laval_get_zoning", arguments: { address: "209 boul Curé-Labelle", response_format: "json" } });
        expect(other.structuredContent.flags).toEqual([]);
        await c.close();
      });

      it("laval_get_roadwork: nearest first, radius bounds, planned toggle, no ended/abandoned", async () => {
        const c = await connectWith(env, era);
        const j: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", response_format: "json" } });
        const locs = j.structuredContent.results.map((r: any) => r.location);
        expect(locs).toEqual(["R1 current 50m", "R7 planned 100m", "R8 multiline 200m", "R2 current 400m"]);
        expect(j.structuredContent.results.map((r: any) => r.distance_m)).toEqual([50, 100, 200, 400]);
        expect(j.structuredContent.radius_m).toBe(500);
        expect(j.structuredContent.results[1].when).toBe("planned");
        const nop: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", include_planned: false, response_format: "json" } });
        expect(nop.structuredContent.results.map((r: any) => r.location)).not.toContain("R7 planned 100m");
        const wide: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", radius_m: 3000, response_format: "json" } });
        expect(wide.structuredContent.results.map((r: any) => r.location)).toContain("R3 far 1000m");
        const narrow: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", radius_m: 100, response_format: "json" } });
        expect(narrow.structuredContent.results.map((r: any) => r.location)).toEqual(["R1 current 50m", "R7 planned 100m"]);
        for (const radius_m of [99, 3001, 250.5]) {
          const bad: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir", radius_m } }).catch(() => ({ isError: true }));
          expect(bad.isError, String(radius_m)).toBe(true);
        }
        const m: any = await c.callTool({ name: "laval_get_roadwork", arguments: { address: "1 place du Souvenir" } });
        const t = textOf(m);
        expect(t).toMatch(/4 road obstruction\(s\) within 500 m/);
        expect(t).toContain("responsible: Ville de Laval");
        expect(t).toContain("traffic: Normale");
        expect(t).not.toMatch(/abandon|R5|R6|R9/i);
        expect(t.trim().split("\n").pop()).toMatch(SOURCE_RE);
        await c.close();
      });

      it("laval_list_permits_near: nearest then newest, since default 2 years, limit/offset bounds, no owner data", async () => {
        const c = await connectWith(env, era);
        const j: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", response_format: "json", limit: 50 } });
        const s = j.structuredContent;
        const nos = s.results.map((r: any) => r.permit_no);
        expect(s.radius_m).toBe(200);
        expect(s.since).toBe(isoDaysAgo(0).replace(/^(\d{4})/, (y) => String(Number(y) - 2)));
        expect(nos[0]).toBe("PN-P1"); // distance 0
        expect(nos).not.toContain("PN-P3"); // 3 years old, outside default since
        expect(nos).not.toContain("PN-P5"); // 600 m
        expect(nos).not.toContain("PN-P9"); // 2016
        // Nearest first, then newest first.
        for (let i = 1; i < s.results.length; i++) {
          const a = s.results[i - 1], b = s.results[i];
          expect(a.distance_m <= b.distance_m).toBe(true);
          if (a.distance_m === b.distance_m) expect(a.issued >= b.issued).toBe(true);
        }
        expect(s.total).toBe(1 + 1 + 60); // P1, P2, 60 extra at 3 place du Souvenir
        expect(s.results.length).toBe(50);
        expect(s.has_more).toBe(true);
        expect(s.next_offset).toBe(50);
        const def: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", response_format: "json" } });
        expect(def.structuredContent.results.length).toBe(15);
        const page2: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", response_format: "json", limit: 50, offset: 50 } });
        expect(page2.structuredContent.results.length).toBe(12);
        expect(page2.structuredContent.has_more).toBe(false);
        const since: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", radius_m: 1000, since: "2010-01-01", limit: 50, offset: 20, response_format: "json" } });
        expect(since.structuredContent.since).toBe("2016-01-01");
        const all: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", radius_m: 1000, since: "2010-01-01", limit: 50, response_format: "json" } });
        const allNos = all.structuredContent.results.map((r: any) => r.permit_no);
        expect(allNos).toContain("PN-P9");
        expect(allNos).not.toContain("PN-P4");
        expect(allNos).not.toContain("PN-P10");
        for (const args of [{ radius_m: 49 }, { radius_m: 1001 }, { limit: 51 }, { limit: 0 }, { offset: -1 }, { since: "yesterday" }]) {
          const bad: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", ...args } }).catch(() => ({ isError: true }));
          expect(bad.isError, JSON.stringify(args)).toBe(true);
        }
        const m: any = await c.callTool({ name: "laval_list_permits_near", arguments: { address: "1 place du Souvenir", limit: 5 } });
        const t = textOf(m);
        expect(t).toContain("contractor: CONSTRUCTION EXEMPLE INC.");
        expect(t).not.toMatch(/1 594 771|matricule|propriétaire|owner/i);
        expect(JSON.stringify(s)).not.toContain("1 594 771");
        expect(t.trim().split("\n").pop()).toMatch(SOURCE_RE);
        expect(t).toContain("Permis de construction, updated 2026-03-31");
        await c.close();
      });
    });
  }

  it("tool errors log nothing about the address (DB failure path)", async () => {
    const broken = makeEnv().env;
    // Addresses loaded but the polygons table vanished: tools must fail cleanly.
    vi.stubGlobal("fetch", directFetch);
    await runOpenData(broken, { fetch: new FakeDQ().fetch, datasets: ["addresses", "districts"] });
    vi.unstubAllGlobals();
    (broken.DB as any).raw.exec("DROP TABLE od_polygons");
    const c = await connectWith(broken, "modern");
    const r: any = await c.callTool({ name: "laval_get_councillor", arguments: { address: "1 place du Souvenir" } });
    expect(r.isError).toBe(true);
    await c.close();
  });
});

describe("importer: locks, admin run, docs", () => {
  it("has its own lock: runs while a crawl holds 'crawl'; a second import is skipped while one runs", async () => {
    const { env } = makeEnv();
    const store = new Store(env.DB);
    expect(await store.acquireLock("crawl", 60_000)).toBe(true);
    const r = await runOpenData(env, { fetch: new FakeDQ().fetch, datasets: ["sectors"] });
    expect(r.datasets.sectors?.ok).toBe(true);
    expect(await store.acquireLock("opendata", 60_000)).toBe(true);
    const r2 = await runOpenData(env, { fetch: new FakeDQ().fetch });
    expect(r2.skipped).toMatch(/another open-data import/);
  });

  it("POST /admin/opendata?dataset=… runs those datasets via donneesquebec only", async () => {
    const { env } = makeEnv();
    const urls: string[] = [];
    const dq = new FakeDQ();
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const u = typeof input === "string" ? input : input.url;
      urls.push(u);
      return dq.fetch(u, init);
    });
    const res = await worker.fetch(new Request("https://x.example/admin/opendata?dataset=addresses,districts", { method: "POST", headers: { Authorization: "Bearer secret" } }), env, {} as any);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(Object.keys(body.datasets).sort()).toEqual(["addresses", "districts"]);
    expect(body.datasets.addresses.ok).toBe(true);
    expect(urls.every((u) => new URL(u).hostname === "www.donneesquebec.ca")).toBe(true);
  });

  it("landing page (fr/en) mentions the address tools and the CC-BY attribution; INSTRUCTIONS mention the tools; docs exist", async () => {
    const { env } = makeEnv();
    const fr = await (await worker.fetch(new Request("https://x.example/?lang=fr"), env, {} as any)).text();
    const en = await (await worker.fetch(new Request("https://x.example/?lang=en"), env, {} as any)).text();
    expect(fr).toContain("Données : Ville de Laval, Données Québec, licence CC-BY 4.0");
    expect(fr).toMatch(/conseiller, zonage, chantiers routiers et permis/);
    expect(en).toMatch(/Ville de Laval, Données Québec, CC-BY 4\.0/);
    expect(en).toMatch(/councillor, zoning, nearby roadwork and building permits/);
    const { INSTRUCTIONS } = await import("../src/mcp");
    for (const t of ["laval_resolve_address", "laval_get_councillor", "laval_get_zoning", "laval_get_roadwork", "laval_list_permits_near"]) expect(INSTRUCTIONS).toContain(t);
    const doc = readFileSync(join(import.meta.dirname, "..", "docs", "open-data.md"), "utf8");
    expect(doc).toMatch(/CC-BY 4\.0/);
    for (const p of Object.values(PKG)) expect(doc).toContain(p);
  });
});

// Unused import guard for fixture constants referenced only in some tests.
void SD;
void csvUrl;
