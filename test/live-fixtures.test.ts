// Regression tests from the live check of 2026-11-14 (scripts/live-check.ts).
import { describe, expect, it } from "vitest";
import { pdfToText } from "../src/extract";
import { BlockedError, PoliteFetcher } from "../src/fetcher";
import { parseNoticesPage, titleFromMinutes } from "../src/parse";
import { hasBody, htmlToText, mainHtml, pdfLinks } from "../src/text";
import { fakeAI, fixture, fixtureText } from "./helpers";

const brd = (body: string, status = 200, ct = "text/html") =>
  new Response(body, { status: 200, headers: { "x-brd-status-code": String(status), "content-type": ct } });
const env = { FETCH_MODE: "brightdata", BRIGHT_DATA_API_KEY: "k" } as any;

describe("live: bot challenge served as HTTP 200", () => {
  const challenge = fixtureText("live/challenge-200.html");

  it("is detected, retried once in Bright Data mode, then succeeds", async () => {
    let n = 0;
    const f = new PoliteFetcher(env, 10, (async () => (++n === 1 ? brd(challenge) : brd("[]", 200, "application/json"))) as any);
    const r = await f.get("https://www.laval.ca/wp-json/wp/v2/press-release");
    expect(r.status).toBe(200);
    expect(n).toBe(2);
    expect(f.requests).toBe(2);
  });

  it("backs off (BlockedError) when the retry is a challenge too", async () => {
    const f = new PoliteFetcher(env, 10, (async () => brd(challenge)) as any);
    await expect(f.get("https://www.laval.ca/x/")).rejects.toBeInstanceOf(BlockedError);
    expect(f.requests).toBe(2);
  });

  it("is not retried in direct mode", async () => {
    let n = 0;
    const f = new PoliteFetcher({ FETCH_MODE: "direct", MIN_DELAY_MS: "0" } as any, 10, (async () => (n++, new Response(challenge, { status: 200 }))) as any);
    await expect(f.get("https://www.laval.ca/x/")).rejects.toBeInstanceOf(BlockedError);
    expect(n).toBe(1);
  });
});

describe("live: council agendas", () => {
  it("titles a coded agenda (CE_ODJ_PUB_…) from its first line", async () => {
    const text = await pdfToText(fakeAI() as any, fixture("live/agenda-142801.pdf").buffer as ArrayBuffer);
    expect(titleFromMinutes(text)).toBe("Ordre du jour de la séance publique du Comité exécutif du mercredi 18 novembre 2026 à 9 h 00");
  });
});

describe("live: public notices pagination", () => {
  it("page 2 is a different page with the same page count", () => {
    const p1 = parseNoticesPage(fixtureText("live/notices-page1-live.html"));
    const p2 = parseNoticesPage(fixtureText("live/notices-page2.html"));
    expect(p1.items.length).toBe(6);
    expect(p2.items.length).toBe(6);
    expect(p2.lastPage).toBe(32);
    expect(p2.items.some((i) => p1.items.some((j) => j.url === i.url))).toBe(false);
    expect(p2.items[0].date <= p1.items.at(-1)!.date).toBe(true);
  });
});

describe("live: empty by-law shells", () => {
  it("have no body and no PDF, on the page and in REST", () => {
    const main = mainHtml(fixtureText("live/bylaw-shell-empty.html"));
    expect(hasBody(htmlToText(main).replace(/^## Règlement L-13022\s*/, ""))).toBe(false);
    expect(pdfLinks(main, "https://www.laval.ca")).toEqual([]);
    const rest = JSON.parse(fixtureText("live/wp-regulation-10331-full.json"));
    expect(rest.content.rendered).toBe("");
    expect(JSON.stringify(rest)).not.toMatch(/\.pdf/i);
  });
});

describe("live: Workers runtime", () => {
  it("calls the global fetch unbound (Workers throws 'Illegal invocation' otherwise)", async () => {
    const { vi } = await import("vitest");
    vi.stubGlobal("fetch", function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
      return Promise.resolve(brd("[]", 200, "application/json"));
    });
    try {
      const r = await new PoliteFetcher(env, 5).get("https://www.laval.ca/wp-json/wp/v2/pages");
      expect(r.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
