// Independent tests (tester 8): pending(limit, now) puts recently published rows first.
import { describe, expect, it } from "vitest";
import { KIND_PRIORITY, type Kind } from "../src/config";
import { RECENT_DAYS, Store, type Discovered } from "../src/store";
import { makeEnv } from "./helpers";

const NOW = new Date("2026-11-15T12:00:00Z");
const d = (id: string, kind: Kind, published_on: string | null): Discovered => ({
  id,
  url: `https://www.laval.ca/${id}/`,
  source: kind === "attachment" ? "attachment" : "x",
  kind,
  title: id,
  published_on,
  date_precision: published_on ? "day" : null,
});
async function store(rows: Discovered[]) {
  const { env } = makeEnv();
  const s = new Store(env.DB);
  await s.upsertDiscovered(rows);
  return { s, env };
}

describe("pending() queue order", () => {
  it("RECENT_DAYS is 30", () => expect(RECENT_DAYS).toBe(30));

  it("recent rows first (newest first, any kind), then the rest by kind priority then date", async () => {
    const { s } = await store([
      d("old-news", "news_release", "2026-01-01"),
      d("old-notice", "public_notice", "2026-09-01"),
      d("recent-att", "attachment", "2026-11-02"),
      d("recent-page", "page", "2026-11-10"),
      d("old-att", "attachment", "2025-01-01"),
      d("old-page-newer", "page", "2026-10-01"),
      d("old-page-older", "page", "2026-05-01"),
    ]);
    const ids = (await s.pending(100, NOW)).map((r) => r.id);
    expect(ids).toEqual(["recent-page", "recent-att", "old-news", "old-notice", "old-page-newer", "old-page-older", "old-att"]);
  });

  it("boundary: exactly 30 days before now is recent, 31 days is not (UTC date of now - 30d)", async () => {
    const { s } = await store([d("d30", "attachment", "2026-10-16"), d("d31", "attachment", "2026-10-15"), d("news", "news_release", "2026-01-01")]);
    expect((await s.pending(10, NOW)).map((r) => r.id)).toEqual(["d30", "news", "d31"]);
    // Just after midnight UTC: now - 30 days is 2026-10-16T00:00:01 -> 2026-10-16 still recent.
    expect((await s.pending(10, new Date("2026-11-15T00:00:01Z"))).map((r) => r.id)).toEqual(["d30", "news", "d31"]);
  });

  it("future dates count as recent and sort before today; null published_on is never recent and goes last within its kind", async () => {
    const { s } = await store([
      d("future", "council_document", "2026-11-18"),
      d("today", "attachment", "2026-11-15"),
      d("null-news", "news_release", null),
      d("dated-news", "news_release", "2020-01-01"),
      d("null-att", "attachment", null),
    ]);
    expect((await s.pending(10, NOW)).map((r) => r.id)).toEqual(["future", "today", "dated-news", "null-news", "null-att"]);
  });

  it("limit is applied after ordering; recent rows only take the slots they need", async () => {
    const rows = [d("r1", "attachment", "2026-11-14"), d("r2", "attachment", "2026-11-13")];
    for (let i = 0; i < 20; i++) rows.push(d(`news${String(i).padStart(2, "0")}`, "news_release", `2025-01-${String(i + 1).padStart(2, "0")}`));
    const { s } = await store(rows);
    const got = (await s.pending(5, NOW)).map((r) => r.id);
    expect(got).toEqual(["r1", "r2", "news19", "news18", "news17"]);
  });

  it("is stable for equal keys across calls (same order twice)", async () => {
    const rows: Discovered[] = [];
    for (let i = 0; i < 30; i++) rows.push(d(`same${i}`, KIND_PRIORITY[i % KIND_PRIORITY.length], i % 2 ? "2026-11-10" : "2026-03-01"));
    const { s } = await store(rows);
    const a = (await s.pending(30, NOW)).map((r) => r.id);
    const b = (await s.pending(30, NOW)).map((r) => r.id);
    expect(a).toEqual(b);
    expect(a.slice(0, 15).every((id) => Number(id.slice(4)) % 2 === 1)).toBe(true);
  });

  it("default now is the current time (old callers keep working)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { s } = await store([d("news", "news_release", "2000-01-01"), d("att-today", "attachment", today)]);
    expect((await s.pending(10)).map((r) => r.id)).toEqual(["att-today", "news"]);
  });

  it("only pending rows are returned", async () => {
    const { s, env } = await store([d("a", "attachment", "2026-11-14"), d("b", "news_release", "2026-11-14")]);
    (env.DB as any).raw.prepare("UPDATE documents SET status='indexed' WHERE id='a'").run();
    expect((await s.pending(10, NOW)).map((r) => r.id)).toEqual(["b"]);
  });
});
