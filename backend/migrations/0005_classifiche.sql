-- CicloAnts v2 — Classifiche: pedalata più lunga, più veloce (media), numero di uscite.
--
-- Il registro dei depositi ricorda a quale uscita appartiene ogni invio (codice casuale creato
-- sul telefono, non collegato a orari o luoghi) e, per la velocità media, il tempo in movimento e
-- la distanza misurati dal telefono. Come il resto del registro, si cancella dopo 30 giorni.

ALTER TABLE deposit_log ADD COLUMN ride_id TEXT;
ALTER TABLE deposit_log ADD COLUMN moving_sec REAL;
ALTER TABLE deposit_log ADD COLUMN distance_m REAL;
CREATE INDEX IF NOT EXISTS idx_deposit_log_ride ON deposit_log(public_key_hash, ride_id);

ALTER TABLE rider_stats ADD COLUMN best_ride_km REAL NOT NULL DEFAULT 0;
ALTER TABLE rider_stats ADD COLUMN best_speed_kmh REAL NOT NULL DEFAULT 0;

-- Uscite già registrate nel registro (dal 20/12/2026): ogni invio era un'uscita intera (< 800 celle)
UPDATE rider_stats SET best_ride_km = coalesce((
  SELECT max(json_array_length(l.cells)) * 0.0162 FROM deposit_log l
  WHERE l.public_key_hash = rider_stats.public_key_hash
    AND (
      rider_stats.period = 'all'
      OR (length(rider_stats.period) = 7 AND strftime('%Y-%m', l.created_at / 1000, 'unixepoch') = rider_stats.period)
      OR (length(rider_stats.period) = 10 AND date(l.created_at / 1000, 'unixepoch', '+1 hour') = rider_stats.period)
    )
), 0);
