// Real MCP client against a running server, both protocol eras, every tool.
// Usage: npm run smoke -- https://laval-mcp.<subdomain>.workers.dev/mcp
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = process.argv[2];
if (!url) {
  console.error("usage: npm run smoke -- https://<worker>/mcp");
  process.exit(1);
}

for (const era of ["legacy", "modern"] as const) {
  const client = new Client(
    { name: "laval-smoke", version: "1.0.0" },
    { versionNegotiation: { mode: era === "legacy" ? "legacy" : { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const { tools } = await client.listTools();
  console.log(`[${era}] tools: ${tools.map((t) => t.name).join(", ")}`);
  const s: any = await client.callTool({ name: "laval_search_documents", arguments: { query: "collecte des ordures", limit: 3 } });
  console.log(`[${era}] search:`, s.isError ? "ERROR" : "ok", s.content[0].text.slice(0, 300).replace(/\n/g, " "));
  const u: any = await client.callTool({ name: "laval_list_updates", arguments: { limit: 3, response_format: "json" } });
  console.log(`[${era}] updates:`, u.isError ? "ERROR" : `${u.structuredContent?.total} total`);
  const first = u.structuredContent?.results?.[0];
  if (first) {
    const d: any = await client.callTool({ name: "laval_get_document", arguments: { id_or_url: first.id, max_chars: 1000 } });
    console.log(`[${era}] get_document:`, d.isError ? "ERROR" : "ok", first.url);
  }
  await client.close();
}
