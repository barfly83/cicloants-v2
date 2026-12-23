# Moderazione e difese contro gli abusi

La mappa dei feromoni è pubblica e chiunque può depositare. Questa pagina spiega come CicloAnts si difende **senza raccogliere dati personali**, e come intervenire a mano quando serve.

## Difese automatiche (nel Worker)

| Difesa | Cosa blocca | Dove |
|---|---|---|
| **Percorso continuo** | Invii di celle sparse ("spruzzi" per colorare la mappa). Un blocco di 800 celle di una traccia vera si spezza al massimo in circa 25 pezzi; il limite è 1 pezzo ogni 15 celle (minimo 12). Risposta `422 implausible`. | `backend/src/abuse.ts` → `isPlausibleTrack` |
| **Tetto per profilo** | 6.000 celle al giorno (~100 km); 2.000 (~32 km) nelle prime 24 ore di vita del profilo. Risposta `429 daily_identity`. | `DAILY_CELLS_PER_IDENTITY`, `DAILY_CELLS_NEW_IDENTITY` |
| **Tetto per rete** | 10 profili nuovi e 12.000 celle al giorno dalla stessa rete (wifi, ufficio, operatore). Risposte `429 daily_newid` / `429 daily_identity`. | `DAILY_NEW_IDENTITIES_PER_NET`, `DAILY_CELLS_PER_NET` |
| **Tetto della colonia** | 15.000 celle al giorno in tutto: protegge il limite gratuito di D1 (100.000 righe scritte al giorno; ogni cella ne costa ~4). Risposta `503 daily_global`. | `DAILY_CELLS_GLOBAL` |
| **Limiti orari** | 60 invii/ora per profilo, 30 segnalazioni/ora, 10 cambi di nome/ora. | `checkRateLimit` in `index.ts` |

I giorni sono giorni UTC (in Italia si azzerano all'una di notte, alle due con l'ora legale).

L'app non perde nulla quando un tetto viene superato: le celle restano "in attesa di invio" e ripartono il giorno dopo. I blocchi non plausibili invece vengono scartati, con un avviso, per non riprovarli all'infinito.

### Privacy delle difese

- **Nessun IP salvato.** Il "tetto per rete" usa un'impronta `SHA-256(segreto | giorno | rete)` troncata: cambia ogni giorno, non permette di risalire all'IP e vive solo nei contatori di `rate_limits`, che si cancellano dopo 48 ore. Per IPv6 si considera la rete /64.
- **Registro dei depositi** (`deposit_log`): per 30 giorni il server ricorda quali celle sono arrivate da quale profilo anonimo (le celle già tagliate, senza ordine né orari di passaggio), così da poter annullare i feromoni di un profilo sospeso. Ogni riga porta anche il codice casuale dell'uscita, il tempo in movimento e la distanza, che servono alle classifiche "pedalata più lunga" e "più veloce". Le righe più vecchie di 30 giorni si cancellano a ogni nuovo deposito.

## Moderazione a mano

Gli endpoint `/api/admin/*` funzionano solo con il token di amministrazione, un *secret* del Worker. Senza token rispondono `404`, come se non esistessero.

### Impostare il token (una volta sola)

```bash
cd backend
openssl rand -hex 32 > ../.chiavi/admin-token.txt   # .chiavi/ è esclusa da git
npx wrangler secret put ADMIN_TOKEN < ../.chiavi/admin-token.txt
```

Nei comandi che seguono:

```bash
API=https://cicloants-api.cicloants.workers.dev
TOKEN=$(cat .chiavi/admin-token.txt)
```

### Chi ha depositato di più

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$API/api/admin/recent?hours=48" | jq
```

Restituisce per ogni profilo: `hash`, `alias`, data di creazione, numero di invii, celle, celle pioniere, primo e ultimo invio, e il totale di celle depositate oggi dalla colonia. Segnali sospetti:

- un profilo nuovo con migliaia di celle pioniere in poche ore;
- tante celle in posti dove nessunə pedala (autostrade, mare);
- molti profili nuovi, nati lo stesso giorno, con depositi simili.

Per vedere dove sono finite le celle, apri la mappa nella zona sospetta.

### Sospendere un profilo e togliere i suoi feromoni

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -d '{"hash":"<hash da /recent>","revert":true}' "$API/api/admin/ban"
```

Effetti:

- il profilo non ottiene più sessioni e non può più depositare né segnalare (risposta `403 banned`);
- sparisce dalla classifica (i suoi totali vengono cancellati) e le sue segnalazioni vengono eliminate;
- con `"revert":true` i suoi depositi degli ultimi 30 giorni vengono sottratti dalla mappa. Le celle passate solo da quel profilo spariscono; le altre perdono il suo contributo. Si sottrae anche il verso di percorrenza di quei depositi. Il verso recuperato per le uscite vecchie (`/api/pheromones/directions`) non è nel registro e non si annulla: non aggiunge peso, e ogni settore resta al massimo pari al peso della cella. Si procede a blocchi di 12 invii per richiesta: se `uploadsLeft` è maggiore di 0, ripeti il comando.

Per togliere la sospensione:

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -d '{"hash":"<hash>"}' "$API/api/admin/unban"
```

I feromoni annullati non tornano: la persona li ridepositerà pedalando.

### Cambiare uno pseudonimo offensivo

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -d '{"hash":"<hash>","alias":"Formica"}' "$API/api/admin/alias"
```

### Eliminare una segnalazione (POI)

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$API/api/admin/poi?id=<uuid della segnalazione>"
```

## Ulteriori difese possibili

- **Cloudflare Turnstile** (captcha invisibile e gratuito) alla creazione del profilo: rende costosi i profili usa e getta automatizzati. Serve creare le chiavi nel pannello di Cloudflare.
- **Evaporazione**: quando verrà riaccesa, anche i feromoni finti sfuggiti alla moderazione svaniranno da soli.
