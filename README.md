# 🐜 CicloAnts — Navigazione ciclistica a feromoni

> **Idea originale.** Riprodurre il meccanismo dell'intelligenza collettiva delle formiche (*Ant Colony Optimization*) applicato alla navigazione urbana in bicicletta. I percorsi migliori non sono i più corti: sono quelli dove lɜ ciclistɜ hanno scoperto qualcosa di speciale. Una rampa abusiva, una scorciatoia sicura, un marciapiede tranquillo, una via secondaria senza traffico. La saggezza emerge dal basso.

CicloAnts è **libera, anonima (zero dati personali), senza abbonamenti** e pensata per uno **smartphone montato sul manubrio**.

- **App web (PWA):** https://cicloants.pages.dev/
- **App Android** (registra anche a schermo spento): [scarica l'APK di sviluppo](https://github.com/cicloants/cicloants/releases/tag/dev)
- **iPhone:** si usa dal browser (Safari). Conviene aggiungerla alla schermata Home (Condividi › Aggiungi alla schermata Home). Durante l'uscita non bloccare lo schermo: iPhone ferma il GPS delle pagine web a schermo spento.
- **API:** https://cicloants-api.cicloants.workers.dev/api/health

📖 **La teoria completa** (stigmergia, ACO, deposito, evaporazione, scelta del percorso, privacy, il tasto SOS) è in **[docs/teoria.md](docs/teoria.md)**, leggibile anche dentro l'app con il pulsante **?**.

---

## Come funziona, in breve

Le formiche (Dorigo, 1992) trovano il percorso ottimale senza un coordinatore centrale:

1. esplorano;
2. lasciano feromone sul percorso;
3. i percorsi con più feromone attirano più formiche;
4. il percorso buono emerge per rinforzo positivo, mentre il feromone dei percorsi abbandonati evapora.

| Formiche | CicloAnts |
|---|---|
| Formica | Ciclistə |
| Feromone chimico | Feromone digitale su celle esagonali H3 di ~11 m |
| Ogni passaggio rinforza la traccia | Ogni uscita depositata: +0.5 / +1 / +1.5 (sconsigliata / normale / ottima) |
| Formica esploratrice | Cella **pioniera**: la prima volta che qualcunə passa da lì |
| Evaporazione | `τ(t) = τ₀ · (1 − ρ)^ore`, con ρ = 0.001/h, dimezzamento ~29 giorni (**oggi spenta**, vedi sotto) |
| Biforcazione | Scelta tra le alternative calcolate da BRouter |
| Il percorso che massimizza la saggezza collettiva | Tratto rosso sulla mappa |

**Scelta del percorso:**

```
punteggio = (1 − α) · punteggio_distanza + α · punteggio_feromoni
```

`α = 0` vuol dire percorso più corto; `α = 1` vuol dire massima fiducia nella saggezza collettiva (predefinito 0.7).

**Le tracce non vengono agganciate alle strade.** Marciapiedi, contromano, rampe e scorciatoie che le mappe ufficiali non conoscono sono proprio l'informazione da raccogliere.

**I feromoni hanno un verso.** Ogni cella ricorda in che verso è stata attraversata (8 settori da 45°): un contromano pedalato solo al ritorno non viene proposto all'andata. Le celle senza verso (depositi vecchi) valgono nei due versi.

### ⚠️ Evaporazione spenta (fase di costruzione mappa)

Per ora i feromoni **non evaporano**: serve accumulare tracce su tutta la mappa finché la comunità è piccola. **Prima della produzione va riaccesa** in due punti con lo stesso valore:

- `EVAPORATION_ENABLED = true` in [`apps/web/src/core/pheromones.ts`](apps/web/src/core/pheromones.ts)
- `EVAPORATION_PER_HOUR = "0.001"` in [`backend/wrangler.toml`](backend/wrangler.toml)

Il server applica già la formula corretta (il vecchio peso decade *prima* di sommare il nuovo passaggio): basta cambiare i due valori.

---

## Cosa fa l'app

- **Pedala**: registrazione dell'uscita.
  - Salvataggio continuo sul telefono, con ripresa dopo un crash o una chiusura del browser.
  - Pausa, e stop a doppio tocco contro gli urti sul manubrio.
  - Fix GPS imprecisi scartati, tratti in auto o in treno tagliati.
  - A fine uscita scegli: **deposita feromoni** (con valutazione), **tieni privata** o **elimina**. L'invio è a blocchi e riprende da solo quando torna la rete.
- **Mappa**:
  - da vicino, puntini colorati (celle da 11 m) lungo i passaggi reali, con la punta nel verso di percorrenza dove la cella è pedalata in un solo verso;
  - da lontano e all'apertura di Pianifica, esagoni aggregati (lato ~76 m); dallo zoom 15,5 le celle vere;
  - sotto lo zoom 9, le **zone mappate**: esagoni H3 di res 6, 5 e 4 (lato ~3, ~8 e ~22 km), riassunto di tutta la mappa ricalcolato ogni ora (solo se ci sono depositi nuovi) da un Cron Trigger del Worker, che fa anche le pulizie del database;
  - in viola, le **piste ciclabili ufficiali** di OpenStreetMap;
  - scala colori logaritmica e relativa alla zona visibile (azzurro → giallo → arancio → rosso, leggibile anche con daltonismo rosso-verde).
- **Pianifica**: percorsi BRouter (sicuro / equilibrato / veloce) ordinati per distanza e feromoni, avviso se la scia della colonia va contro un senso unico di OpenStreetMap, tappe intermedie, guida vocale (spenta di default, si accende dal pulsante 🔈 in Pedala), ricalcolo se esci dal percorso, export GPX.
- **Uscite**: uscite da decidere, coda di invio, punti segnalati al volo da completare, storico, import ed export GPX.
- **Formicaio** (separato dalle funzioni di guida): statistiche personali e classifica anonima delle formiche cicliste (km, uscite, celle pioniere; totale e del mese). I km li calcola il server dalle celle, non si dichiarano.
- **SOS**: pressione prolungata per 1,5 s. Mostra posizione e Plus Code anche offline, chiamata al 112, SMS con la posizione a un contatto di fiducia, sirena e flash. Il perché è spiegato in [docs/teoria.md](docs/teoria.md#il-tasto-sos-perché-cè).
- **Radio**: preferite Radio Onda Rossa, Rai Radio 3 e Radio Quar, più la ricerca su Radio Browser. Il volume si abbassa durante gli avvisi vocali.

## Privacy

- Nessun account: l'identità è una chiave **ECDSA P-256** generata sul telefono; la chiave privata non lascia mai il dispositivo.
- La traccia completa **resta sul telefono**. Al server arrivano solo le celle attraversate, con il verso di percorrenza, in ordine alfabetico (non cronologico), **dopo aver tagliato i primi e gli ultimi 300 m**.
- Per la classifica il server conserva solo **totali per pseudonimo**.
- Per poter annullare i feromoni finti, il server ricorda **per 30 giorni** quali celle sono arrivate da quale profilo anonimo; poi la riga si cancella. Nessun IP viene salvato: i limiti per rete usano un'impronta cifrata che cambia ogni giorno (dettagli in [docs/moderazione.md](docs/moderazione.md)).
- Contatti SOS, bozze POI e storico delle uscite restano in `IndexedDB` sul dispositivo.

---

## Sviluppo

Requisiti: Node.js 18+ (CI su Node 22).

```bash
npm install
npm run dev                       # PWA in locale
npm test && npm run typecheck     # test (geo, tracce, privacy, feromoni, GPX, crypto, markdown) + tipi

# Backend locale (Worker + D1)
npm run backend:db:migrate:local
echo 'JWT_SECRET=una-stringa-lunga-almeno-32-caratteri' > backend/.dev.vars
npm run backend:dev
```

### App Android

La PWA viene impacchettata con **Capacitor 6**. La registrazione in background usa `@capacitor-community/background-geolocation`, un servizio in primo piano con notifica fissa. A ogni push su `main` GitHub Actions compila l'APK e lo pubblica nella release [`dev`](https://github.com/cicloants/cicloants/releases/tag/dev). Dettagli in [docs/android-apk.md](docs/android-apk.md).

### Deploy (GitHub Actions)

Il workflow [`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) esegue test, typecheck e build su ogni push/PR. Su `main`:

- applica le migrazioni D1, aggiorna il Worker e pubblica la PWA su Cloudflare Pages (secret `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`);
- compila e pubblica l'APK Android (secret `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`).

## Architettura

Vedi [docs/architettura.md](docs/architettura.md).

## Storia

La prima versione (vanilla JS + Leaflet + Supabase) è su [barfly83/cicloants](https://github.com/barfly83/cicloants). I suoi feromoni (13 uscite, aprile 2026) sono stati convertiti nel formato attuale con [`scripts/import-v1.ts`](scripts/import-v1.ts), applicando le stesse regole di privacy di oggi.

## Licenza

CicloAnts è software libero, rilasciato con licenza **[GNU Affero General Public License v3.0](LICENSE)** (AGPL-3.0 o successive). Puoi usarlo, studiarlo, modificarlo e ridistribuirlo. Se ne pubblichi una versione modificata, anche solo come sito o servizio online, devi rendere disponibile il codice con la stessa licenza.

## Contatti

Segnalazioni, idee e collaborazioni sono benvenute: scrivi dal modulo su **[cicloants.github.io](https://cicloants.github.io/#contatti)** oppure apri una [issue](https://github.com/cicloants/cicloants/issues).
