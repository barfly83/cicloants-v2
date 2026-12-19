-- Migrazione 0003: celle feromone di dettaglio (H3 res 12, ~11 m) + classifica anonima
--
-- 1) Le celle diventano res 12. Si aggiungono centro (lat/lng) e cella "genitore" res 10
--    per servire la mappa per zona (bbox) e la vista aggregata da lontano.
--    La tabella era vuota al momento della migrazione (dic 2026): nessun backfill necessario.
ALTER TABLE pheromone_cells ADD COLUMN lat REAL;
ALTER TABLE pheromone_cells ADD COLUMN lng REAL;
ALTER TABLE pheromone_cells ADD COLUMN res INTEGER;
ALTER TABLE pheromone_cells ADD COLUMN parent_h3 TEXT;

CREATE INDEX IF NOT EXISTS idx_phero_res_lat_lng ON pheromone_cells(res, lat, lng);
CREATE INDEX IF NOT EXISTS idx_phero_parent ON pheromone_cells(parent_h3);

-- 2) Statistiche per identità anonima: SOLO totali, mai quali celle/luoghi.
--    period = 'all' oppure 'AAAA-MM' (classifica del mese).
CREATE TABLE IF NOT EXISTS rider_stats (
  public_key_hash TEXT NOT NULL,
  period          TEXT NOT NULL,
  km              REAL NOT NULL DEFAULT 0,
  rides           INTEGER NOT NULL DEFAULT 0,
  cells           INTEGER NOT NULL DEFAULT 0,
  pioneer_cells   INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (public_key_hash, period)
);

CREATE INDEX IF NOT EXISTS idx_rider_stats_period_km ON rider_stats(period, km DESC);
