# Ottimizzazione del database dei feromoni

> Stato: **passi 1–3 fatti** (migrazione `0007_riquadri.sql`, 23/12/2026). Il passo 4 (cache ai bordi) resta facoltativo: serve quando molte persone guardano la stessa zona.
>
> Misurato sulla copia del database: la vista da lontano di Roma legge ~617 righe invece di 9.616 (15 volte meno); ogni cella depositata aggiorna 1 indice invece di 3.

## Il problema (misurato il 20/12/2026)

Piano gratuito Cloudflare D1: **5 milioni di righe lette/giorno**, **100.000 righe scritte/giorno**, 500 MB per database. Quando un limite si supera, le richieste falliscono fino alle 00:00 UTC.

| Misura | Valore |
|---|---|
| Celle nel database | 3.301 |
| Righe lette nelle 24 ore | 1,38 milioni (1 persona + test) |
| Vista "da lontano" di Roma (`GROUP BY parent_h3`) | restituisce 376 righe, ne **legge 5.473** |
| Vista di dettaglio, riquadro di ~1 km | legge 495 righe per restituirne poche decine |

Cause:

1. **Letture**: l'indice `idx_phero_res_lat_lng (res, lat, lng)` filtra solo per latitudine; per la longitudine scorre tutta la fascia. La vista da lontano somma a ogni richiesta tutte le celle fini della zona. Il costo cresce con i dati, non con ciò che si vede.
2. **Scritture**: ogni cella depositata aggiorna la tabella e 3 indici (`idx_pheromone_updated`, `idx_phero_res_lat_lng`, `idx_phero_parent`), quindi circa 4 righe scritte per cella. Un'uscita di 15 km (~900 celle) costa ~4.000 righe: il piano gratuito regge ~20 uscite/giorno.

## La soluzione

### 1. Codice riquadro (tile) per le celle fini

- Nuova colonna `tile INTEGER` = riquadro di 0,02° × 0,02° (~2,2 × 1,7 km a Roma):
  `tile = CAST(floor((lat + 90) * 50) AS INTEGER) * 100000 + CAST(floor((lng + 180) * 50) AS INTEGER)`.
- Calcolabile in SQL, quindi il riempimento delle celle esistenti è un semplice `UPDATE`.
- Indice `idx_phero_tile (res, tile)`.
- Query di dettaglio: il Worker calcola l'elenco dei riquadri che coprono il bbox e lo passa come JSON:
  `WHERE res = 12 AND tile IN (SELECT value FROM json_each(?)) AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`
  (D1 ammette al massimo 100 parametri: per questo l'elenco va in un solo parametro JSON).
- Effetto: righe lette ≈ righe dei riquadri visibili, non dell'intera fascia di latitudine.

### 2. Tabella precalcolata per la vista da lontano

```sql
CREATE TABLE pheromone_coarse (
  h3 TEXT PRIMARY KEY,          -- cella res 10 (~70 m)
  weight REAL NOT NULL,
  reports_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  tile INTEGER NOT NULL          -- riquadro 0,1° per le viste ampie
);
CREATE INDEX idx_coarse_tile ON pheromone_coarse(tile);
```

- Aggiornata a ogni deposito con lo stesso upsert con decadimento delle celle fini, raggruppando le celle per `parent_h3`. La formula `peso·(1−r)^Δh + nuovo` è lineare, quindi le somme restano corrette anche con l'evaporazione accesa.
- Riempimento iniziale:
  `INSERT INTO pheromone_coarse SELECT parent_h3, sum(weight), sum(reports_count), max(updated_at), avg(lat), avg(lng), <tile 0,1°> FROM pheromone_cells WHERE res = 12 GROUP BY parent_h3`.
- La GET `res=10` legge da qui: circa 1 riga ogni 50 celle fini.

### 3. Meno indici

- Eliminare `idx_pheromone_updated`: serve solo alla GET senza bbox, da rimuovere o limitare.
- Eliminare `idx_phero_parent`, che non serve più con la tabella precalcolata.
- Eliminare `idx_phero_res_lat_lng`, sostituito da `idx_phero_tile`.
- Risultato: ~2 righe scritte per cella invece di ~4.

### 4. (Facoltativo) Cache ai bordi

- Il client chiede i feromoni per riquadri fissi (allineati alla griglia `tile`) invece che per bbox arbitrari.
- Il Worker mette in cache ogni riquadro con la Cache API per 60–120 s.
- Chi guarda la stessa zona entro quel tempo non costa nessuna lettura.
- ⚠️ La Cache API non funziona sugli indirizzi `*.workers.dev` (documentazione Cloudflare): questo passo richiede prima un dominio proprio.

### 5. Pulizie e vista da lontano fuori dalle richieste (fatto, 25/12/2026)

- Un Cron Trigger orario (`src/maintenance.ts`, `[triggers]` in `wrangler.toml`) cancella contatori anti-abuso e codici di accesso scaduti, il registro dei depositi oltre 30 giorni e la classifica giornaliera più vecchia di ieri. Prima lo faceva ogni richiesta.
- Lo stesso cron ricalcola il riassunto della vista da lontano (`overview_cache`), solo se da allora sono arrivati depositi: una lettura di `pheromone_coarse` all'ora al massimo, invece che ogni 10 minuti.

## Stima

Letture ridotte di 20–50 volte e scritture di circa la metà: abbastanza per un circuito di qualche decina di persone sul piano gratuito.

## Come procedere

1. Migrazione `backend/migrations/000N_tiles_and_coarse.sql`: colonna `tile`, riempimento, tabella `pheromone_coarse`, riempimento, nuovi indici, rimozione dei vecchi.
2. Worker: GET fine/coarse con le nuove query; POST che aggiorna anche `pheromone_coarse`.
3. Prova con `wrangler dev` su una copia del database: confrontare `meta.rows_read` prima e dopo.
4. Push su `main`: la CI applica la migrazione in produzione.
5. Controllare dopo 24 ore con `npx --workspace=backend wrangler d1 info cicloants-db` (`rows_read_24h`, `rows_written_24h`).
