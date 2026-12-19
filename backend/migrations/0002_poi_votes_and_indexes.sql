-- Migrazione 0002: voti unici anonimi sui POI + indici per pulizia scadenze

CREATE TABLE IF NOT EXISTS poi_votes (
  poi_id          TEXT NOT NULL,
  voter_hash      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (poi_id, voter_hash),
  FOREIGN KEY (poi_id) REFERENCES pois(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auth_nonces_exp ON auth_nonces(expires_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_exp ON rate_limits(expires_at);
