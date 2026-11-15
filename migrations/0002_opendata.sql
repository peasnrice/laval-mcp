-- Phase 1 address tools: City of Laval open data from Données Québec (CC-BY 4.0).
-- Coordinates are NAD83 / MTM zone 8 (EPSG:32188), in metres.
-- Every table is versioned: the importer loads a new `version`, then flips the dataset's
-- meta key `od:<dataset>` (JSON with the active version) and deletes the old rows, so
-- queries (which always filter on the active version) never see a half-loaded dataset.

-- geolocalisation-des-adresses
CREATE TABLE od_addresses (
  version INTEGER NOT NULL,
  civic INTEGER NOT NULL,            -- CIVIQUE
  letter TEXT NOT NULL DEFAULT '',   -- ALPHA, upper case ('' when none)
  street TEXT NOT NULL,              -- RUE as published, e.g. "Boulevard Curé-Labelle"
  street_key TEXT NOT NULL,          -- normalised street (src/address.ts streetKey)
  ex_ville TEXT NOT NULL,            -- EX_VILLE
  x REAL NOT NULL,
  y REAL NOT NULL
);
CREATE INDEX od_addresses_key ON od_addresses(version, street_key, civic);

-- One row per street and ex-ville, built from od_addresses at import (fuzzy matching).
CREATE TABLE od_streets (
  version INTEGER NOT NULL,
  street_key TEXT NOT NULL,
  street TEXT NOT NULL,
  ex_ville TEXT NOT NULL,
  civic_min INTEGER NOT NULL,
  civic_max INTEGER NOT NULL,
  n INTEGER NOT NULL
);
CREATE INDEX od_streets_key ON od_streets(version, street_key);

-- Electoral districts, zoning (cdu-type-milieux) and planning sectors.
CREATE TABLE od_polygons (
  layer TEXT NOT NULL,               -- district | zoning | sector
  version INTEGER NOT NULL,
  id TEXT NOT NULL,                  -- district NUMERO, zone TM_ZONE, sector NO_SECTEUR
  attrs TEXT NOT NULL,               -- JSON of the published attributes
  minx REAL NOT NULL,
  miny REAL NOT NULL,
  maxx REAL NOT NULL,
  maxy REAL NOT NULL,
  wkt TEXT NOT NULL
);
CREATE INDEX od_polygons_bbox ON od_polygons(layer, version, minx, maxx, miny, maxy);

-- chantiers-routiers: only rows not ended more than 7 days before the import and not "Abandonné".
CREATE TABLE od_roadwork (
  version INTEGER NOT NULL,
  type TEXT,
  status TEXT,
  starts TEXT,                       -- YYYY-MM-DDTHH:MM:SS (local time, as published)
  ends TEXT,
  remark TEXT,
  nature TEXT,
  alert511 TEXT,
  circulation TEXT,
  public TEXT,
  obstruction TEXT,                  -- ENTRAVE
  responsible TEXT,
  location TEXT,
  minx REAL NOT NULL,
  miny REAL NOT NULL,
  maxx REAL NOT NULL,
  maxy REAL NOT NULL,
  wkt TEXT NOT NULL
);
CREATE INDEX od_roadwork_bbox ON od_roadwork(version, minx, maxx, miny, maxy);

-- permis-de-construction since 2016-01-01, geocoded at import against od_addresses.
CREATE TABLE od_permits (
  version INTEGER NOT NULL,
  permit_no TEXT,
  type TEXT,
  type_descr TEXT,
  category TEXT,
  building_type TEXT,
  issued TEXT,                       -- YYYY-MM-DD
  structure TEXT,
  fee REAL,                          -- COUT_PERMIS: the permit fee, not the cost of the work
  floors INTEGER,
  units INTEGER,
  area REAL,                         -- SUP_CA
  contractor TEXT,
  address TEXT,                      -- ADRESSE as published
  ex_ville TEXT,
  occupancy_start TEXT,
  occupancy_end TEXT,
  x REAL,                            -- NULL when the address did not match
  y REAL
);
CREATE INDEX od_permits_xy ON od_permits(version, x, y);
CREATE INDEX od_permits_date ON od_permits(version, issued);

-- Set by POST /admin/requeue: the next index run re-indexes the document even when its
-- text hash is unchanged (e.g. a long document indexed truncated before splitting existed).
-- Cleared when the document is indexed again or marked dead.
ALTER TABLE documents ADD COLUMN force_reindex INTEGER NOT NULL DEFAULT 0;

-- A staged text bigger than one D1 row (2 MB, e.g. a very long WordPress page) keeps its
-- first part in staged_text and the rest here, in order (part 1, 2, …).
CREATE TABLE staged_text_parts (
  doc_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (doc_id, part)
);
