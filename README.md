# Laval MCP (unofficial)

An MCP server that lets Claude, ChatGPT and other assistants answer questions about the
City of Laval, citing documents published on https://www.laval.ca. **Not affiliated with
the City.** Content belongs to the City; we store text only and always link the original.

## How it works

- **Cloudflare Worker** + D1 (documents, text, chunks, FTS5, changelog) + Vectorize
  (bge-m3 embeddings) + Workers AI (embeddings, PDF → text).
- **Daily cron (09:00 UTC) fetches only deltas**:
  - WordPress REST API, per type (`press-release`, `regulation`, `registry-document`, `pages`):
    `modified_after=<last cursor − 1 h>` → usually 4 requests total.
  - Public notices listing (`/avis-publics/`): page 1, more pages only if page 1 had new items.
  - Only documents whose **text hash changed** are re-embedded; timestamp-only bumps are ignored.
- **Removal sweep** every `SWEEP_DAYS` (default 7): lists ids only (`_fields=id`: one request per
  100 items per type, plus one per public-notices page) and marks vanished documents gone. It refuses to remove
  anything if a listing fails or more than 20 % would disappear at once.
- **Changelog**: every added / updated / removed document is a row in `changes`, served at
  `GET /changes?since=YYYY-MM-DD` and used by `laval_list_updates`.
- Tools: `laval_search_documents`, `laval_list_updates`, `laval_get_document`.

`FETCH_MODE`: `brightdata` (Web Unlocker; laval.ca's Cloudflare challenge blocks plain clients)
or `direct` (polite crawler, ≥4 s between requests). Switch to `direct` if the City allows our
User-Agent; see `docs/email-laval-web-team.md`.

## Develop

```bash
nvm use            # Node ≥ 22.13
npm install
npm test           # offline: fake D1/Vectorize/AI + fixtures from laval.ca
npm run typecheck
```

## Deploy (Workers Paid plan: the full index won't fit the Free plan's Vectorize limits)

```bash
npx wrangler login
npx wrangler d1 create laval-mcp                  # paste database_id into wrangler.jsonc
npx wrangler d1 migrations apply laval-mcp --remote
npx wrangler vectorize create laval-mcp --dimensions=1024 --metric=cosine
# metadata indexes BEFORE the first insert (they are not backfilled)
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=kind --type=string
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=lang --type=string
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=date --type=number
openssl rand -hex 32 | tee .admin-token | npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put BRIGHT_DATA_API_KEY
npx wrangler deploy
# Confirm bge-m3 really returns 1024-d vectors in `data` (Cloudflare doesn't document it):
curl -X POST -H "Authorization: Bearer $(cat .admin-token)" https://laval-mcp.<subdomain>.workers.dev/admin/check-embeddings
npm run smoke -- https://laval-mcp.<subdomain>.workers.dev/mcp

# First full index, driven from your machine, executed by the Worker:
ADMIN_TOKEN=$(cat .admin-token) npm run backfill -- https://laval-mcp.<subdomain>.workers.dev --batch 25
```

Admin (Bearer `ADMIN_TOKEN`, POST): `/admin/crawl?max=N&requests=N&sweep=1&index_only=1`,
`/admin/unblock`, `/admin/runs`, `/admin/check-embeddings`. Public: `/`, `/health`, `/changes`, `/mcp`.
