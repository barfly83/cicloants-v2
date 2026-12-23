-- Ottimizzazione letture/scritture (piano in docs/piano-ottimizzazione-db.md).
--
-- 1) Ogni cella fine sa in che riquadro da 0,02° × 0,02° (~2 km) sta: la vista di dettaglio legge
--    solo i riquadri visibili invece di tutta la fascia di latitudine.
ALTER TABLE pheromone_cells ADD COLUMN tile INTEGER;
UPDATE pheromone_cells
   SET tile = CAST((lat + 90) * 50 AS INTEGER) * 100000 + CAST((lng + 180) * 50 AS INTEGER)
 WHERE lat IS NOT NULL AND lng IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_phero_tile ON pheromone_cells(res, tile);

-- 2) Vista da lontano già sommata: un esagono H3 res 10 (~70 m) per riga, aggiornato a ogni deposito
--    (invece di sommare tutte le celle fini a ogni richiesta). Riquadro da 0,1° (~10 km).
CREATE TABLE IF NOT EXISTS pheromone_coarse (
  h3            TEXT PRIMARY KEY,
  weight        REAL NOT NULL CHECK (weight >= 0),
  reports_count INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  lat           REAL NOT NULL,
  lng           REAL NOT NULL,
  tile          INTEGER NOT NULL
);
INSERT OR REPLACE INTO pheromone_coarse (h3, weight, reports_count, updated_at, lat, lng, tile)
SELECT parent_h3, sum(weight), sum(reports_count), max(updated_at), avg(lat), avg(lng),
       CAST((avg(lat) + 90) * 10 AS INTEGER) * 10000 + CAST((avg(lng) + 180) * 10 AS INTEGER)
  FROM pheromone_cells
 WHERE res = 12 AND parent_h3 IS NOT NULL AND lat IS NOT NULL
 GROUP BY parent_h3;
CREATE INDEX IF NOT EXISTS idx_coarse_tile ON pheromone_coarse(tile);

-- 3) Meno indici da aggiornare a ogni cella depositata (~2 righe scritte per cella invece di ~4)
DROP INDEX IF EXISTS idx_pheromone_updated;
DROP INDEX IF EXISTS idx_phero_parent;
DROP INDEX IF EXISTS idx_phero_res_lat_lng;
