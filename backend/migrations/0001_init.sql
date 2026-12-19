-- CicloAnts v2 — Schema D1 (SQLite) Zero-PII & Append-Only
-- Nessuna email, nessuna password, nessun numero di telefono, nessun IP salvato.

CREATE TABLE IF NOT EXISTS anon_identities (
  public_key_hash TEXT PRIMARY KEY,
  public_key_jwk  TEXT NOT NULL,
  alias           TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_nonces (
  nonce           TEXT PRIMARY KEY,
  public_key_hash TEXT NOT NULL,
  expires_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pheromone_cells (
  h3              TEXT PRIMARY KEY,
  weight          REAL NOT NULL CHECK (weight >= 0),
  reports_count   INTEGER NOT NULL DEFAULT 1 CHECK (reports_count >= 1),
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pheromone_updated ON pheromone_cells(updated_at DESC);

CREATE TABLE IF NOT EXISTS pois (
  id              TEXT PRIMARY KEY,
  author_hash     TEXT NOT NULL,
  lat             REAL NOT NULL CHECK (lat BETWEEN -85 AND 85),
  lng             REAL NOT NULL CHECK (lng BETWEEN -180 AND 180),
  category        TEXT NOT NULL CHECK (category IN ('hazard', 'shortcut', 'water', 'ramp', 'parking', 'shop', 'viewpoint', 'other')),
  description     TEXT NOT NULL,
  upvotes         INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pois_lat_lng ON pois(lat, lng);
CREATE INDEX IF NOT EXISTS idx_pois_created ON pois(created_at DESC);

-- Anti-abuso basato solo su hash identità anonima + finestra oraria (zero IP).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key      TEXT PRIMARY KEY,
  count           INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
);
