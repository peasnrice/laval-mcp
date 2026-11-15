# Open data for the address tools

The address tools (`laval_resolve_address`, `laval_get_councillor`, `laval_get_zoning`,
`laval_get_roadwork`, `laval_list_permits_near`) use only the City of Laval's open data
published on Données Québec. The importer (`src/opendata.ts`) contacts
`https://www.donneesquebec.ca/` and nothing else: every URL, including redirects, is
checked against that host. It never contacts laval.ca or a City API and never uses
Bright Data.

## Licence

All six datasets are published by Ville de Laval under **CC-BY 4.0**
(https://www.donneesquebec.ca/licence/#cc-by). Every tool result ends with:

> Source: Ville de Laval, Données Québec (CC-BY 4.0), *dataset title*, updated *date*

The landing page carries "Données : Ville de Laval, Données Québec, licence CC-BY 4.0".

## Datasets

The CSV resource of each package is used. Sizes and dates are from `package_show` on 2026-11-15.

| Id | Package | Size | Data date | Publisher's frequency | Kept |
|---|---|---|---|---|---|
| addresses | `geolocalisation-des-adresses` | 15.7 MB, 135,672 rows | 2025-08-19 | annual | all |
| districts | `limites-des-districts-electoraux-des-dernieres-elections-municipales` | 0.3 MB, 22 districts | 2026-05-20 | irregular | all |
| zoning | `cdu-type-milieux` | 7.3 MB | 2026-10-16 | as needed | all |
| sectors | `limites-des-secteurs-d-amenagement` | 67 KB, 6 sectors | 2025-04-01 | not planned | all |
| roadwork | `chantiers-routiers` | 25.8 MB (history since 2017) | 2026-11-05 | daily | not "Abandonné" and not ended more than 7 days before the import |
| permits | `permis-de-construction` | 40.8 MB, 172,168 rows (since 1991) | 2026-03-31 | daily | issued on or after 2016-01-01 |

Columns not kept: permit `LOTS` and `ADRESSE_DETAILS`. Nothing about owners is in the data or the output.

## Coordinates

The CSV files use NAD83 / MTM zone 8 (EPSG:32188), in metres. The district dataset
states this for its CSV and SHP files. The address and roadwork descriptions say
"WGS84 (EPSG:4326)", but that applies to the GeoJSON/KML files: the CSV values are
projected. Cross-check: 1 Place du Souvenir (Chomedey, City Hall) is
`POINT (285689.645 5045755.9375)` in the address CSV, which matches the City's geocoder
(285689.645, 5045755.938). Distances are plain Euclidean metres. The importer refuses a
file whose coordinates fall mostly outside Laval in MTM 8 (`CoordinateSystemError`), for
example if a file switched to degrees.

## Refresh

- Cron `0 8 * * *` (08:00 UTC) runs the importer and nothing else. It has its own lock
  (`lock:opendata`) and no Bright Data request budget.
- Manual run: `POST /admin/opendata` with `Authorization: Bearer $ADMIN_TOKEN`. Optional
  `?dataset=addresses,permits` (comma-separated ids from the table) and `force=1`
  (reload even if unchanged).
- A dataset is skipped when its CSV's `last_modified` hasn't changed. Permits also reload
  when a new address version is loaded, since they're geocoded against it.
- Each dataset loads into a new `version`. The meta key `od:<id>` (JSON with the active
  version, title, data date and row count) changes only after the load completes, and the
  old rows are deleted after that. A failure leaves the previous version in place. The
  next run deletes partial rows. `od_status:<id>` records the last attempt (error name
  only), and `od_last_run` records the whole report.

## Known staleness and limits

- Addresses are updated about once a year (last 2025-08-19): new buildings may be
  missing. The tools then use the nearest number on the street and say so.
- Councillors are as of the district file (2026-05-20). The file can lag behind an
  election or by-election.
- Roadwork is entered by the City "mainly in summer". An obstruction may be missing or
  may have ended early.
- Permits: the file was last updated 2026-03-31 even though it's described as daily. A
  permit is placed on the map only when its `ADRESSE` matches the address list, so
  unmatched permits (no civic number, a new address) can't be found by distance. The tool
  shows the share that matched. `COUT_PERMIS` is the permit fee ("le coût du permis selon
  la règlementation"), not the cost of the work.
- Zoning: the PI_* fields mark particular territories (PIIA and others). The plain-language
  labels are our reading of the field names. Permitted uses and standards are in the Code
  de l'urbanisme, and the tool says it isn't legal advice.
- Lot (cadastre) numbers aren't in the address data.

## Privacy

Addresses are tool arguments. They're never logged: errors are logged by name only
(`logErrorName`), and the importer logs dataset ids and error names, never row contents.
