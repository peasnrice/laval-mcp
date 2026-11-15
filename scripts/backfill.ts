// Drives the first full index from your machine; all work runs in the deployed Worker.
// Usage: ADMIN_TOKEN=… npm run backfill -- https://laval-mcp.<subdomain>.workers.dev [--batch 25] [--budget 6000]
//
// Safe to stop and restart at any time: discovery cursors, the pending queue and every
// indexed document are saved in D1 as the Worker goes, so a re-run continues where the
// last one stopped. This script also rides out network errors, a crawl lock left by a
// dropped connection (expires after 20 min) and the Worker's 20-minute back-off.
// --budget caps the Bright Data requests this invocation may spend (default: no cap).
// Documents are indexed newest first per kind, so stopping early keeps the most recent.
const base = process.argv[2]?.replace(/\/$/, "");
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const token = process.env.ADMIN_TOKEN;
if (!base || !token) {
  console.error("usage: ADMIN_TOKEN=… npm run backfill -- https://<worker> [--batch 25] [--budget N]");
  process.exit(1);
}
const batch = arg("batch", 25);
const budget = arg("budget", Infinity);
const perCall = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 19);
let totalRequests = 0;
let failuresInARow = 0;

for (let run = 1; ; run++) {
  const left = budget - totalRequests;
  if (left <= 0) {
    console.log(`${stamp()} budget of ${budget} requests reached. Re-run to continue.`);
    break;
  }
  const qs = new URLSearchParams({ max: String(batch), requests: String(Math.min(perCall, left)) });
  let r: any;
  try {
    const res = await fetch(`${base}/admin/crawl?${qs}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15 * 60_000),
    });
    if (res.status === 401 || res.status === 403) {
      console.error(`${stamp()} HTTP ${res.status}: check ADMIN_TOKEN.`);
      process.exit(1);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    r = await res.json();
    failuresInARow = 0;
  } catch (e) {
    failuresInARow++;
    const wait = Math.min(10, failuresInARow) * 60_000;
    console.log(`${stamp()} run ${run}: ${e instanceof Error ? e.message : e} — retrying in ${wait / 60_000} min (progress is saved)`);
    if (failuresInARow >= 12) {
      console.error(`${stamp()} 12 failures in a row; stopping. Re-run later to continue.`);
      process.exit(1);
    }
    await sleep(wait);
    continue;
  }

  totalRequests += r.requests ?? 0;
  if (r.skipped) {
    // Another crawl holds the lock (e.g. the previous call's connection dropped) or the
    // Worker is backing off after a block: wait it out instead of stopping.
    const until = /backing off until (\S+)/.exec(r.skipped)?.[1];
    const wait = until ? Math.max(60_000, Date.parse(until) - Date.now() + 30_000) : 2 * 60_000;
    console.log(`${stamp()} skipped: ${r.skipped} — waiting ${Math.round(wait / 60_000)} min`);
    await sleep(wait);
    continue;
  }
  const disc = Object.entries(r.discovered ?? {})
    .map(([k, v]: any) => `${k}+${v.added}${v.done ? "" : "…"}`)
    .join(" ");
  console.log(
    `${stamp()} run ${run}: indexed ${r.indexed}, unchanged ${r.unchanged}, dead ${r.dead}, failed ${r.failed}, pending ${r.pending_left}, requests ${r.requests} (total ${totalRequests}) ${disc}`,
  );
  if (r.errors?.length) console.log("  errors:", r.errors.slice(0, 3).join(" | "));
  if (r.blocked) console.log(`  blocked: ${r.blocked} — the Worker backs off for 20 min; waiting.`);
  const discovering = Object.values(r.discovered ?? {}).some((v: any) => !v.done);
  if (!r.blocked && !discovering && !r.budget_exhausted && r.pending_left === 0) {
    console.log(`${stamp()} Backfill complete. ${totalRequests} requests.`);
    break;
  }
}
export {};
