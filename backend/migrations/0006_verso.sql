-- Verso di percorrenza dei feromoni.
-- d0..d7 = peso depositato andando in ciascuno degli 8 settori da 45° (d0 verso nord, d2 est,
-- d4 sud, d6 ovest). Evaporano come `weight`. La parte di `weight` che non sta in nessun settore
-- (passaggi registrati prima di questa versione) vale in entrambi i versi.
ALTER TABLE pheromone_cells ADD COLUMN d0 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d1 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d2 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d3 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d4 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d5 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d6 REAL NOT NULL DEFAULT 0;
ALTER TABLE pheromone_cells ADD COLUMN d7 REAL NOT NULL DEFAULT 0;

-- Registro dei depositi: i versi (maschere di bit parallele a `cells`), per poterli annullare
ALTER TABLE deposit_log ADD COLUMN dirs TEXT;
