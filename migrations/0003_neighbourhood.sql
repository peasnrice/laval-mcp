-- Neighbourhood guide: two more City of Laval open-data sets from Données Québec (CC-BY 4.0).
-- Versioned like the tables of 0002_opendata.sql: queries read the version in meta `od:<dataset>`.

-- sites-de-loisirs (resource dated 2021-01-21). One row per site (cd_site); the published file
-- has one row per facility (plateau), kept here as a JSON array. The file has no coordinates:
-- each site is placed at import by matching its civic number and street to od_addresses.
CREATE TABLE od_sites (
  version INTEGER NOT NULL,
  code TEXT NOT NULL,                -- cd_site
  name TEXT NOT NULL,                -- nom_site, as published (often upper case)
  site_type TEXT,                    -- descr_type_site: Parc, Centre communautaire, École, Aréna...
  sector_no TEXT,                    -- no_secteur: 1 to 6, 7 (Régional), 10 (Centre de la nature) or NULL
  sector_name TEXT,                  -- nom_secteur
  phone TEXT,                        -- telephone (the sector's leisure office)
  civic INTEGER,                     -- no_civique; NULL when not given
  street TEXT,                       -- nom_rue as published
  postal_code TEXT,
  facilities TEXT NOT NULL,          -- JSON [{"name","type","capacity","no_booking"}], no_booking: true (O), false (N), null
  x REAL,                            -- MTM zone 8, NULL when the site could not be placed
  y REAL,
  ex_ville TEXT,                     -- of the matched address; NULL when not placed
  geo_street TEXT,                   -- street of the matched address, as in the address list
  geo_civic INTEGER,                 -- civic number of the matched address
  match TEXT                         -- exact | nearest_civic | NULL (not placed)
);
CREATE INDEX od_sites_xy ON od_sites(version, x, y);

-- pistes-cyclables-et-pietonnieres (resource dated 2026-04-10): cycling and walking paths.
CREATE TABLE od_bike_paths (
  version INTEGER NOT NULL,
  type_code TEXT,                    -- TYPE_VOIE (a numeric code)
  equipment TEXT,                    -- TYPE_EQUIPEMENT: Bande cyclable, Piste cyclable, Chaussée désignée...
  surface TEXT,                      -- REVETEMENT_VOIE
  route_verte TEXT,                  -- ROUTE_VERTE_NO
  route_cmm TEXT,
  velo_express TEXT,
  agro_circuit TEXT,                 -- CIRCUIT_AGROTOURISTIQUE
  tour_ile TEXT,
  length_m REAL NOT NULL,
  minx REAL NOT NULL,
  miny REAL NOT NULL,
  maxx REAL NOT NULL,
  maxy REAL NOT NULL,
  wkt TEXT NOT NULL
);
CREATE INDEX od_bike_paths_bbox ON od_bike_paths(version, minx, maxx, miny, maxy);
