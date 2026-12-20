-- CicloAnts v2 — Anti-abuso senza dati personali (nessun IP, nessuna email).
--
-- 1. Un profilo anonimo può essere bloccato (banned_at): non ottiene più sessioni e
--    sparisce dalla classifica.
-- 2. Registro dei depositi per 30 giorni: quali celle ha depositato quale profilo anonimo.
--    Serve SOLO per poter annullare i feromoni finti di un profilo bloccato; dopo 30 giorni
--    le righe vengono cancellate e i depositi non sono più collegabili a nessuno.

ALTER TABLE anon_identities ADD COLUMN banned_at INTEGER;

CREATE TABLE IF NOT EXISTS deposit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  public_key_hash TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  quality         REAL NOT NULL,
  cells           TEXT NOT NULL,   -- array JSON di indici H3 res 12
  pioneer         INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_deposit_log_created ON deposit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_deposit_log_identity ON deposit_log(public_key_hash, created_at);
