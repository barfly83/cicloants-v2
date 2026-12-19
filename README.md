# CicloAnts v2

Navigazione ciclistica collaborativa basata su **intelligenza collettiva (feromoni / ACO)**, progettata per essere **libera, anonima (zero dati personali)**, **senza abbonamenti** e pensata per uno **smartphone montato sul manubrio**.

- **App live (PWA):** https://cicloants.pages.dev/
- **API live (Worker + D1 `WEUR`):** https://cicloants-api.cicloants.workers.dev/api/health
- **Frontend (PWA):** Vite + TypeScript + MapLibre GL JS (vista 3D *course-up* centrata sulla bici)
- **Backend:** Cloudflare Workers + D1 SQLite (0 €, **nessuna pausa per inattività**) dietro interfaccia astratta `SyncAdapter`
- **Identità:** Chiave crittografica anonima **ECDSA P-256** generata in locale (zero email, zero password, codice di recupero esportabile)
- **Servizi in sella:** POI "al volo" (bozze modificabili post-pedalata), SOS con pressione prolungata (112, SMS locale, Plus Code offline, flash/sirena), Radio Web (Radio Browser API + audio ducking)

## Avvio rapido in locale

Requisiti: Node.js 18+ (funziona anche con 20/22).

```bash
# 1. Installa tutte le dipendenze (frontend + backend)
npm install

# 2. Avvia la PWA in locale (funziona anche offline/senza backend)
npm run dev

# 3. Esegui test automatici (geo, Plus Code, privacy, feromoni, crypto ECDSA) e typecheck
npm test
npm run typecheck

# 4. (Opzionale) In un altro terminale, avvia il backend Cloudflare Worker + D1 locale
npm run backend:db:migrate:local
npm run backend:dev
```

Per provare la navigazione 3D *course-up* **senza uscire in bici**, nella schermata **Pedala** puoi premere **Simula giro** (simula una pedalata a Roma con heading dinamico, svolta vocale e telemetria reale).

## Deploy gratuito su Cloudflare (0 €, nessuna carta richiesta per il piano Free)

### 1. Backend (Cloudflare Worker + D1)
```bash
cd backend
npx wrangler login
npx wrangler d1 create cicloants-db
# Copia il database_id stampato in backend/wrangler.toml
npx wrangler d1 migrations apply cicloants-db --remote
npx wrangler secret put JWT_SECRET   # inserisci una stringa casuale lunga (>= 32 caratteri)
npx wrangler deploy
```

### 2. Frontend (Cloudflare Pages)
1. Collega il repository a **Cloudflare Pages** (oppure carica `apps/web/dist`).
2. Impostazioni build:
   - Build command: `npm run build`
   - Output directory: `apps/web/dist`
   - Variabile d'ambiente: `VITE_API_BASE_URL=https://cicloants-api.<tuo-sottodominio>.workers.dev`

## Deploy automatico (GitHub Actions)

Il workflow [`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) esegue automaticamente `npm test`, `npm run typecheck` e `npm run build` su ogni push/PR verso `main`.

Su push verso `main`, se è presente il secret **`CLOUDFLARE_API_TOKEN`** nel repository (`CLOUDFLARE_ACCOUNT_ID` è già configurato), applica le eventuali nuove migrazioni D1, aggiorna il Worker **`cicloants-api`** e pubblica la PWA su **Cloudflare Pages** (`cicloants.pages.dev`).

Permessi consigliati per il token API Cloudflare (User API Tokens → Create Custom Token):
- `Account` → `Workers Scripts` → `Edit`
- `Account` → `D1` → `Edit`
- `Account` → `Cloudflare Pages` → `Edit`

## Note sulla privacy
- Le tracce GPS **non** vengono mai inviate intere al server: il client rimuove automaticamente i primi e ultimi 300 m (`ENDPOINT_TRIM_METERS`) e invia solo celle aggregate **H3**.
- Contatti SOS, bozze POI e storico personale restano confinati in `IndexedDB` sul dispositivo.
- La chiave privata dell'identità anonima non lascia mai il dispositivo.

## Architettura
Vedi [docs/architettura.md](docs/architettura.md).
