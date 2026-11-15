# laval.ca access check — 2026-11-14

Polite manual check: one request at a time, ≥5 s apart, honest User-Agent
(`laval-mcp-research/0.1 (unofficial civic information project; one-off manual check)`),
`Accept-Language: fr-CA`. No attempt to solve or evade any challenge.

| URL | Result |
|---|---|
| `https://www.laval.ca/robots.txt` | **200**, WordPress rules (`Disallow: /wp-admin/`), advertises `sitemap_index.xml` |
| `https://www.laval.ca/sitemap_index.xml` | **403**, `cf-mitigated: challenge` ("Just a moment…") |
| `https://www.laval.ca/` | **403**, `cf-mitigated: challenge` |
| `https://www.laval.ca/wp-json/` | **403**, `cf-mitigated: challenge` |

Conclusion: Cloudflare's managed challenge applies to every non-JS client on the
whole site except robots.txt. robots.txt itself does not forbid crawling, so this is a
WAF/bot-management setting, not a policy statement. **A crawler can't run until the city
allows it.** Next step: email the web team (draft in `email-laval-web-team.md`).

Still to verify: same URLs from a real browser (expected: works after the
challenge), and from a Cloudflare Worker (`/admin/diagnose`) once one exists.

## Open data (Données Québec, organisation `ville-de-laval`)

130 datasets, CKAN API at `https://www.donneesquebec.ca/recherche/api/3/action/package_search?fq=organization:ville-de-laval`.
Mostly geospatial/statistical. Possibly useful later as extra tools or context:
Chantiers routiers (updated 2026-11-05), Contrats octroyés, Liste des élus,
Présence des élus au conseil, Calendrier des activités, Matières résiduelles acceptées
par collecte, Permis de construction. **No news, public notices or by-laws**, so this can't
replace the crawler.

## Structure (sample fetched 2026-11-14 via Bright Data Web Unlocker, 16 requests, saved in `test/fixtures/raw/`)

- WordPress + WPML (FR default, EN under `/en/`, `hreflang` alternates), Rank Math sitemaps.
- `sitemap_index.xml` → 25 sub-sitemaps: `press-release-sitemap{1,2}` (~1,000), `registry-document-sitemap1..9`
  (~4,500), `regulation-sitemap` (56), `page-sitemap1..3` (~1,400), plus events, place, municipal-permit,
  contaminated-land, municipal-councilor, missing-person, category. `post-sitemap` is empty.
- **REST API open**: `/wp-json/wp/v2/{press-release,registry-document,regulation,pages,events,…}`, with
  `date`, `modified`, `link`, `content.rendered`; supports `per_page`, `modified_after`.
  - press-release: full HTML body in `content`; links under `/organisation-municipale/salle-presse/communiques-presse/<slug>/`.
  - regulation: some have body text, many (`Règlement L-13133`) are empty shells around a PDF.
  - registry-document ("Documents du greffe"): no `content`; title is a code such as
    `CE_PV_HC_09h07_2026_11_11` (executive committee, minutes, closed session, date) or `CE_ODJ_PUB_…` (agenda).
    `/documents/<id>/` **serves the PDF directly** (text PDF, PDFsharp, no OCR needed).
- **Public notices**: `/organisation-municipale/avis-publics-memoires/avis-publics/` is server-rendered, 192 notices,
  `.public-notice-item > a.public-notice-item__inner[href=…/wp-content/uploads/YYYY/MM/*.pdf]`,
  `time.post-item__date[datetime="YYYY-MM-DD HH:MM:SS"]`, `.public-notice-item__title--span`, summary list.
  Day-precision dates. Not a WP post type, so this listing page is the source.

## Verified facts used in the code (2026-11-14)

| Fact | Source |
|---|---|
| "Appelez-nous au 311 ou au 450 978-8000 si vous êtes à l'extérieur de Laval"; Mon–Fri 7 h–19 h, Sat 8 h–17 h | https://www.laval.ca/organisation-municipale/311-services-en-ligne/nous-joindre/ |
| `modified_after` + `orderby=modified&order=asc` returns only later items, oldest first | live API, `press-release?modified_after=2026-11-05T12:00:00…` → 3 items after that date |
| Past the last page: HTTP 400 `{"code":"rest_post_invalid_page_number"}` (Bright Data: `x-brd-status-code: 400`) | live API, `regulation?page=999` |
| `_fields=id&orderby=id&order=asc&per_page=100` works (sweep) | live API, `regulation` → 100 ids |
| REST lists **more** by-laws than the sitemap (100 on page 1 vs 56 in `regulation-sitemap.xml`; only 29 of those 100 in the sitemap), all French | live API vs sitemap |
| 83/100 recent registry documents have plain titles ("ATTRIBUTION – CONTRAT DOS-…"); 17 are coded (`CE_PV_HC_…`, `CE_ODJ_PUB_…`, `CE_PV_PUB_…`, `CM_PV_ORD_…`, `CM_ODJ_ORD_…`) | `registry-document?per_page=100&_fields=id,title,date` |
| `CE_PV_HC_09h07_2026_11_11` = "PROCÈS-VERBAL D'UNE SÉANCE À HUIS CLOS DU COMITÉ EXÉCUTIF DE LA VILLE DE LAVAL tenue le mercredi 11 novembre 2026 à 9 h 07". Other codes are **not** translated; titles come from each document's first line | `/documents/142802/` (text PDF) |
| `/documents/<id>/` returns `content-type: application/pdf` | same request |

Cloudflare limits used (developers.cloudflare.com, read 2026-11-14): Vectorize topK ≤ 100 without values/metadata,
upsert ≤ 1000/batch in Workers, metadata indexes don't cover earlier vectors; D1 1000 queries per invocation (a batch = 1),
row/string ≤ 2,000,000 bytes, ≤ 100 bound parameters; Workers Paid cpu_ms ≤ 300,000, Cron Trigger wall time 15 min,
10,000 subrequests; rate-limit `simple.period` must be 10 or 60; `AI.toMarkdown({name, blob})` → `{format, data, error}`.
**Not documented:** bge-m3's output field and dimensions; checked at runtime and via `/admin/check-embeddings`.

Read 2026-11-14 during the code review:

| Fact | Source |
|---|---|
| Vectorize operators: `$eq $ne $in $nin $lt $lte $gt $gte`; the shorthand `{ key: "value" }` is documented as "Implicit `$eq` operator" (so `src/search.ts` is fine as written) | https://developers.cloudflare.com/vectorize/reference/metadata-filtering/ |
| Workers Logs: each invocation writes an invocation log with "the Request, Response, and related metadata"; fetch invocations get a message with the request method and URL. Whether bodies/headers are recorded is **not stated**. `observability.logs.invocation_logs = false` turns invocation logs off (set in `wrangler.jsonc`); console output is still kept. Retention on Paid: 7 days (pricing changes Dec 1, 2026, so the landing page says "limited time") | https://developers.cloudflare.com/workers/observability/logs/workers-logs/ |
| HTTP-triggered Workers: "no hard limit on duration" (wall time unlimited); CPU default 30 s, up to 5 min via `limits.cpu_ms`; `waitUntil` ≤ 30 s after the response. So `/admin/crawl` (backfill) is bounded by CPU and our request budget, not wall time | https://developers.cloudflare.com/workers/platform/limits/ |
| `/author/<slug>/` URLs appear as `author_link` in REST items (kept in `EXCLUDED_PATH_PREFIXES`); `/wp-admin/` is in robots.txt | `test/fixtures/wp-regulation.json`, `test/fixtures/robots.txt` |

## Live check, 2026-11-14 (`scripts/live-check.ts`, 31 Bright Data requests)

| Fact | Evidence |
|---|---|
| Totals (`X-WP-Total`, forwarded by Bright Data): press-release 643, regulation 129, registry-document 4537, pages 694; not indexed: events 533, facility 667, posts 49, municipal-permit 52 | `?per_page=1&_fields=id` per type |
| No English via REST: `press-release?lang=en` and `/en/wp-json/wp/v2/press-release` both return `[]` | `test/fixtures/live/` (raw responses in the run's output dir) |
| Notices: 6 per page, 32 pages; `noticesPageUrl(2)` returns different, older items | `test/fixtures/live/notices-page{1-live,2}.html` |
| Bright Data can return HTTP 200 with a self-reloading `<title>One moment, please...</title>` page instead of JSON (1 of 31 requests); now detected and retried once | `test/fixtures/live/challenge-200.html` |
| Some by-laws are empty shells: no body, no PDF on the page, nothing in REST (`acf: []`), e.g. L-13022, L-13196 → correctly marked `empty` | `test/fixtures/live/bylaw-shell-empty.html`, `wp-regulation-10331-full.json` |
| Coded agendas start "Ordre du jour de la séance publique du Comité exécutif du mercredi 18 novembre 2026 à 9 h 00" (no "tenue le") | `test/fixtures/live/agenda-142801.pdf` |
| Pages link many PDFs: 64 pages modified in 21 days linked 536 PDFs (258 on assemblées-publiques-consultation alone) | live `pages?modified_after=…` |
| Extraction checked on real data: 4 releases, 4 pages, 2 by-laws with bodies (linking 4 and 2 PDFs), 3 coded + 3 plain registry PDFs, 3 notice PDFs, 2 attachments, all with clean text | report in the run's output dir |

Sizing: backfill listings ≈ 94 requests (7 + 2 + 46 + 7 WP pages + 32 notices pages); fetches ≈ 4537 registry PDFs
+ ~192 notice PDFs + by-law shells + page attachments (≥ 536; the site-wide number is unknown). Weekly sweep ≈ 94 requests.
