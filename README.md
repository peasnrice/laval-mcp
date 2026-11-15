# Laval MCP (unofficial)

This server lets an AI assistant (Claude, ChatGPT or any other app that supports MCP) answer questions about the City of Laval, Québec. Its answers come from documents the City publishes on https://www.laval.ca and from the City's open data on Données Québec. Every answer links to the original source.

It is not affiliated with the City of Laval. It is not legal advice. For anything official, call 311 (450 978-8000 from outside Laval) or use https://www.laval.ca/organisation-municipale/311-services-en-ligne/nous-joindre/. In an emergency, call 9-1-1.

## Connect it

The connector URL is:

```
https://laval-mcp.oiliest-bland2a.workers.dev/mcp
```

No account or sign-in is needed.

- Claude: Customize, then Connectors, then + and "Add custom connector". Paste the URL and leave OAuth empty.
- ChatGPT: Settings, then Apps & Connectors, then Advanced, and turn on Developer mode. Choose Create, paste the URL and set authentication to none.
- Claude Code: `claude mcp add --transport http laval https://laval-mcp.oiliest-bland2a.workers.dev/mcp`
- Cursor or VS Code: `{"url": "https://laval-mcp.oiliest-bland2a.workers.dev/mcp"}`

The home page, https://laval-mcp.oiliest-bland2a.workers.dev/, shows the same steps in French and English, along with how many documents are indexed and when the index was last refreshed.

## What you can ask

You can ask in any language. Most source documents are in French, and the assistant translates them.

- "Which public notices were published this week?"
- "What does the new snow-removal policy say?"
- "When did the executive committee last meet and what did it decide?"
- "Who is the city councillor for 1, place du Souvenir?"
- "What is the zoning at my address?"
- "Is there roadwork planned near my street?"
- "Which building permits were issued near this address since January?"
- "I just moved to Chomedey. What is there near 1 place du Souvenir?"

The connector also adds five ready-made shortcuts to your assistant's menu: what's new, find a by-law, council decisions, explain a document, and a welcome guide to a neighbourhood.

## What it covers

From laval.ca:

- press releases
- public notices
- by-laws
- documents from the clerk's office (council and committee agendas and minutes)
- service pages and the PDFs attached to them

Long documents, such as the Code de l'urbanisme, are split into sections so the assistant can read the part it needs.

From the City's open data on Données Québec (licence CC-BY 4.0), for any Laval street address:

- the address itself and its ex-ville (Chomedey, Sainte-Rose and so on)
- the electoral district and its city councillor
- the planning sector
- the zoning (type de milieu from the Code de l'urbanisme)
- roadwork nearby
- building permits issued nearby since 2016
- for an address or a neighbourhood (an ex-ville such as Chomedey, an electoral district or a planning sector): parks, playgrounds, splash pads, pools, rinks, community centres, sports fields and skate parks, from the City's list of leisure sites. That list was last updated in January 2021, so it may be out of date.
- cycling and walking paths near an address

It does not cover snow removal status, collection schedules, schools, bus stops, library hours, property assessments, tax bills, 311 requests, permit status or bookings. These would need data or permission from the City that this service doesn't have.

## The tools

The assistant picks the tool itself. You don't need to name them.

- `laval_search_documents` searches laval.ca documents by meaning and keywords. Results are ordered by relevance, with dates and links.
- `laval_list_updates` lists what was published since a given date: news, notices and council documents by default.
- `laval_get_document` reads one document in full, page by page. The assistant uses it before giving dates, amounts or deadlines.
- `laval_resolve_address` finds an address and returns its ex-ville, district, councillor, planning sector and zone.
- `laval_get_councillor` gives the councillor and their contact details for an address or a district.
- `laval_get_zoning` gives the zone at an address, with links to related sections of the Code de l'urbanisme.
- `laval_get_roadwork` lists roadwork near an address: current, upcoming, and ended in the last 7 days.
- `laval_list_permits_near` lists building permits issued near an address.
- `laval_neighbourhood_guide` gives a guide to a neighbourhood from an address or an area name (ex-ville, district or planning sector): leisure places by category, the councillor, cycling paths and roadwork near an address, recent City news about the area, and laval.ca pages for newcomers. It also says what the open data doesn't cover.

Each document can also be read as the resource `laval://document/{id}`.

### How answers are structured

Every tool returns readable text along with structured data, and the structured data has the same fields every time. This makes answers predictable for assistants and for programs that read them.

- A field that is unknown or doesn't apply is `null`. It is never left out. An empty list is `[]`.
- When a lookup finds nothing, the result is still a normal answer. Its `status` is `"not_found"` and `message` says what to try next. When several addresses match, `status` is `"ambiguous"` and `candidates` lists them, so the assistant can ask which one you mean.
- An error is returned only when something actually failed, such as invalid input or the service being briefly unavailable.
- Each result has a `source` that says where the data came from: the laval.ca site and when the index was last refreshed, or the Données Québec dataset with its data date and licence.
- Long lists come in pages. `next_offset` gives the next page, and it is `null` on the last page.

## How fresh the data is

- New and changed laval.ca documents are checked once a day at 09:00 UTC. The first full index is still being built, at up to 500 requests a day, so some older documents are not searchable yet.
- The open data is checked every day at 08:00 UTC. A dataset is reloaded only when the City updates it on Données Québec. Each dataset has its own schedule: the address list is updated about once a year, while roadwork and permits are updated daily.
- Every answer gives the date of its source, and the assistant is told to mention it. Older documents may be out of date.

## Privacy

This service does not record your questions. Cloudflare keeps technical logs, without your questions, for a limited time. The assistant you use has its own privacy rules. The open data has no information about property owners.

## For developers

The server is a Cloudflare Worker, with these parts:

- D1 holds documents, text, chunks, full-text search, the changelog and the open data.
- Vectorize holds the bge-m3 embeddings.
- Workers AI creates the embeddings and turns PDFs into text.

laval.ca blocks plain clients with a Cloudflare challenge, so the crawler fetches it through Bright Data's Web Unlocker (`FETCH_MODE=brightdata`). Open data comes straight from donneesquebec.ca. See `docs/open-data.md` for the datasets, and `docs/email-laval-web-team.md` for the request to the City.

Scheduled runs (`wrangler.jsonc`):

- `0 9 * * *`: daily delta crawl of laval.ca.
- `30 * * * *`: hourly backlog run for the first full index, capped at `DAILY_REQUEST_BUDGET` (500) requests a day across all runs.
- `0 8 * * *`: open-data import.

### Develop

```bash
nvm use            # Node 22.13 or later
npm install
npm test           # offline: fake D1, Vectorize and AI, with fixtures from laval.ca
npm run typecheck
```

`evals/` holds realistic questions with automatic checks, and a runner that uses the Claude API. Running it costs API credit. See the header of `evals/run.ts`.

### Deploy

A push to `main` deploys through Workers Builds. Workers Builds does not apply D1 migrations, so apply them before pushing:

```bash
npx wrangler d1 migrations apply laval-mcp --remote
```

A first-time setup needs the Workers Paid plan, because the full index doesn't fit the Free plan's Vectorize limits:

```bash
npx wrangler login
npx wrangler d1 create laval-mcp                  # paste database_id into wrangler.jsonc
npx wrangler d1 migrations apply laval-mcp --remote
npx wrangler vectorize create laval-mcp --dimensions=1024 --metric=cosine
# create the metadata indexes before the first insert (they are not backfilled)
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=kind --type=string
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=lang --type=string
npx wrangler vectorize create-metadata-index laval-mcp --propertyName=date --type=number
openssl rand -hex 32 | tee .admin-token | npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put BRIGHT_DATA_API_KEY
npx wrangler deploy
curl -X POST -H "Authorization: Bearer $(cat .admin-token)" https://laval-mcp.<subdomain>.workers.dev/admin/check-embeddings
npm run smoke -- https://laval-mcp.<subdomain>.workers.dev/mcp
```

The `check-embeddings` call confirms that bge-m3 returns 1024-dimension vectors. Cloudflare doesn't document this.

### Routes

- Public: `/`, `/health`, `/changes?since=YYYY-MM-DD`, `/mcp`.
- Admin: these take POST with `Authorization: Bearer $ADMIN_TOKEN`.
  - `/admin/crawl?max=N&requests=N&sweep=1&index_only=1`
  - `/admin/requeue?id=…` or `?url=…`
  - `/admin/opendata?dataset=…&force=1`
  - `/admin/unblock`
  - `/admin/runs`
  - `/admin/check-embeddings`

Never commit `.admin-token` or any API key.
