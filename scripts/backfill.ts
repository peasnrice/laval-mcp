// Drives the first full index from your machine; all work runs in the deployed Worker.
// Usage: ADMIN_TOKEN=… npm run backfill -- https://laval-mcp.<subdomain>.workers.dev [--batch 25] [--max-runs 400]
const base = process.argv[2]?.replace(/\/$/, "");
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const token = process.env.ADMIN_TOKEN;
if (!base || !token) {
  console.error("usage: ADMIN_TOKEN=… npm run backfill -- https://<worker> [--batch 25] [--max-runs 400]");
  process.exit(1);
}
const batch = arg("batch", 25);
const maxRuns = arg("max-runs", 400);
let totalRequests = 0;

for (let run = 1; run <= maxRuns; run++) {
  const qs = new URLSearchParams({ max: String(batch), requests: "400" });
  const res = await fetch(`${base}/admin/crawl?${qs}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    console.error(`run ${run}: HTTP ${res.status} ${await res.text()}`);
    process.exit(1);
  }
  const r: any = await res.json();
  totalRequests += r.requests ?? 0;
  const disc = Object.entries(r.discovered ?? {})
    .map(([k, v]: any) => `${k}+${v.added}${v.done ? "" : "…"}`)
    .join(" ");
  console.log(
    `run ${run}: indexed ${r.indexed}, unchanged ${r.unchanged}, dead ${r.dead}, failed ${r.failed}, pending ${r.pending_left}, requests ${r.requests} (total ${totalRequests}) ${disc}`,
  );
  if (r.errors?.length) console.log("  errors:", r.errors.slice(0, 3).join(" | "));
  if (r.skipped) {
    console.log(`  skipped: ${r.skipped}`);
    break;
  }
  if (r.blocked) {
    console.log(`  blocked: ${r.blocked} — the Worker backs off for an hour. Re-run later.`);
    break;
  }
  const discovering = Object.values(r.discovered ?? {}).some((v: any) => !v.done);
  if (!discovering && !r.budget_exhausted && r.pending_left === 0) {
    console.log("Backfill complete.");
    break;
  }
}
export {};
