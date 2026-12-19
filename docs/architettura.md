# CicloAnts v2 — Architettura Definitiva

> **Stack bloccato:** PWA offline-first (**Vite + TypeScript + MapLibre GL JS**) + backend gratuito senza pause (**Cloudflare Pages + Workers + D1 SQLite**) tramite interfaccia astratta `SyncAdapter` per migrare un domani su VPS / PocketBase / self-hosting senza riscrivere l'app.

## Principi chiave
1. **Zero costi fissi / zero abbonamenti**: Cloudflare Pages + Workers + D1 (free tier senza pausa di inattività), OpenFreeMap (tile vettoriali gratuite), BRouter (routing ciclabile open), Photon (geocoding OSM), Radio Browser API (streaming radio aperte).
2. **Anonimato vero (Zero-PII)**:
   - Identità locale basata su coppia di chiavi crittografiche **ECDSA P-256** (Web Crypto API nativa, compatibile al 100% con browser mobile, WebView Android e Cloudflare Workers senza librerie esterne).
   - La chiave privata resta solo in `IndexedDB` (esportabile come **codice di recupero** testuale per cambio telefono).
   - Sul server vengono salvati solo `public_key_hash`, la chiave pubblica in formato JWK/SPKI e un eventuale pseudonimo casuale (es. `Formica-4821`). Nessuna email, nessuna password, nessun numero di telefono, nessun IP loggato nel DB.
3. **Privacy delle tracce GPS**:
   - **Troncamento estremi (*endpoint privacy*)**: rimozione automatica dei primi e ultimi 300 m prima dell'aggregazione.
   - **Nessuna traccia grezza inviata al server**: solo le celle **H3** attraversate (risoluzione 12, lato ~11 m; aggregate a risoluzione 10, ~76 m, per le viste da lontano) con validazione anti-abuso e schema **append-only** (nessun client può cancellare feromoni altrui).
   - **Nessun aggancio alla rete stradale**: marciapiedi, contromano e scorciatoie sono l'informazione da raccogliere.
   - **Classifica anonima**: tabella `rider_stats` con soli totali per identità (km calcolati dal server, uscite, celle, celle pioniere).
   - **Dati sensibili solo locali**: contatti SOS, storico personale e bozze POI non pubblicate restano in `IndexedDB`.
4. **UX da manubrio**:
   - Vista **3D *course-up*** (`pitch: 55°`, `bearing` allineato al senso di marcia, bicicletta posizionata nel terzo inferiore dello schermo).
   - Tema ad alto contrasto leggibile alla luce solare, pulsanti grandi utilizzabili con guanti, **Screen Wake Lock** attivo.
   - **POI "al volo"** in 1 tap (salvato subito come bozza locale con vibrazione) → completamento, modifica posizione, descrizione e pubblicazione una volta scesi dalla bici.
   - **Pulsante SOS** con pressione prolungata (1.5 s) anti-tocco accidentale → coordinate grandi + **Plus Code (OLC)** offline + `tel:112` + `sms:` precompilato verso contatto locale + segnale acustico/flash.
   - **Radio Web** (Radio Browser API) con **MediaSession API**, riconnessione automatica e **audio ducking** durante gli avvisi vocali di svolta.

## Struttura repository
```text
CicloAnts/
├── docs/architettura.md       # Questo documento
├── docs/teoria.md             # Teoria (ACO, feromoni, privacy, SOS) — mostrata anche in app
├── scripts/import-v1.ts       # Conversione una tantum dei feromoni della v1
├── apps/web/                  # PWA Vite + TypeScript + MapLibre GL JS
│   ├── android/               # Progetto nativo Capacitor (registrazione in background)
│   └── src/
│       ├── core/              # Domini puri: tipi, geo/PlusCode, pulizia tracce, privacy, feromoni, GPX
│       ├── storage/           # IndexedDB locale
│       ├── services/          # Identità P-256, SyncAdapter, Routing, Radio, sorgente GPS (web/nativa)
│       ├── nav/               # MapLibre 3D course-up + Navigatore GPS/Simulato
│       └── ui/                # Controller UI: pianifica, pedala, uscite, formicaio, profilo, teoria
└── backend/                   # Cloudflare Worker + D1 (SQLite)
    ├── migrations/            # 0001 init · 0002 voti POI · 0003 celle res 12 + classifica
    └── src/                   # API append-only + verifica firme ECDSA P-256 + JWT
```

## Sicurezza e portabilità
- Il frontend comunica col server **solo** tramite `SyncAdapter`: cambiare Cloudflare D1 con PocketBase o una VPS propria richiede di scrivere un solo nuovo adapter.
- Tutte le tabelle critiche (`pheromone_cells`, `pois`) sono protette da autenticazione challenge-response firmata, validazione range coordinate, lunghezza massima payload e *rate limiting* per identità anonima.
- Nessuna chiave privata o segreto applicativo viene committato nel repository (`JWT_SECRET` si imposta con `wrangler secret put JWT_SECRET`).

## Feromoni: flusso dei dati
1. **Registrazione** (`RideNavigator` + `geoSource`): punti ogni ≥ 6 m, fix > 30 m scartati, salvataggio continuo in `IndexedDB` (`activeRide`).
2. **Pulizia** (`core/track.ts`): tratti spezzati su pause, buchi GPS e velocità > 60 km/h.
3. **Privacy** (`core/privacy.ts`): taglio di 300 m a inizio e fine lungo il percorso, infittimento ogni 4 m, celle H3 res 12 uniche in ordine alfabetico.
4. **Invio** (`SyncAdapter`): blocchi da 800 celle, coda resiliente per uscita (`pendingCells`).
5. **Server** (`POST /api/pheromones`): un'unica query `INSERT … SELECT FROM json_each(?)` (D1 free: max 50 query per richiesta), con decadimento del vecchio peso prima della somma se `EVAPORATION_PER_HOUR` > 0.
6. **Lettura** (`GET /api/pheromones?s&w&n&e&res=12|10`): celle per zona, pesi già "attuali".
