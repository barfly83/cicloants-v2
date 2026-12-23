-- Vista da lontano ("zone mappate"): riassunto di tutta la mappa in esagoni grandi (H3 res 4, 5, 6),
-- ricalcolato dal Worker al massimo ogni 10 minuti e letto da qui. Una sola riga (id = 1).
CREATE TABLE IF NOT EXISTS overview_cache (
  id INTEGER PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
