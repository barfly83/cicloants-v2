# Come funziona CicloAnts

> **Idea originale.** Riprodurre il meccanismo dell'intelligenza collettiva delle formiche (*Ant Colony Optimization*) applicato alla navigazione urbana in bicicletta. I percorsi migliori non sono i più corti: sono quelli dove lɜ ciclistɜ hanno scoperto qualcosa di speciale. Una rampa abusiva, una scorciatoia sicura, un marciapiede tranquillo, una via secondaria senza traffico. La saggezza emerge dal basso.

## Le formiche e la stigmergia

Una formica da sola non sa dov'è la strada migliore. Eppure una colonia la trova, senza nessunə che coordini.

Il trucco si chiama **stigmergia** (Grassé, 1959): gli individui non comunicano direttamente, ma modificano l'ambiente e reagiscono alle modifiche lasciate dagli altri. Le formiche lo fanno con il **feromone**, una traccia chimica:

1. All'inizio esplorano più o meno a caso.
2. Camminando, lasciano feromone sul terreno.
3. Le tracce con più feromone attirano più formiche.
4. Più formiche passano, più feromone si deposita: il percorso buono si rinforza da solo.
5. Il feromone **evapora**: le tracce abbandonate svaniscono e la colonia si adatta se le condizioni cambiano.

Il celebre esperimento del **doppio ponte** (Deneubourg et al., 1990; Goss et al., 1989) lo mostra bene. Con due ponti di lunghezza diversa tra nido e cibo, in poco tempo quasi tutte le formiche usano quello corto: chi lo percorre torna prima e lo "profuma" più in fretta.

Marco **Dorigo** (1992) trasformò questa idea in un algoritmo di ottimizzazione, l'**Ant System**, capostipite della famiglia *Ant Colony Optimization* (ACO).

## Dalle formiche allɜ ciclistɜ

| Formiche | CicloAnts |
|---|---|
| Formica | Ciclistə |
| Feromone chimico sul terreno | Feromone digitale su celle di ~11 m |
| Ogni passaggio rinforza la traccia | Ogni uscita depositata aggiunge +1 alle celle attraversate |
| Formica esploratrice | Cella **pioniera**: la prima volta che qualcunə passa da lì |
| Evaporazione | Decadimento esponenziale nel tempo (oggi **spento**, vedi sotto) |
| Biforcazione del sentiero | Scelta tra le alternative di percorso |
| Il percorso che massimizza la saggezza collettiva | Tratto rosso sulla mappa |

C'è una differenza importante: le formiche cercano il percorso più **corto**. CicloAnts no. Unə ciclistə che allunga di 300 m per evitare un vialone a quattro corsie sta dicendo qualcosa di prezioso, e quel "voto con le ruote" è proprio ciò che vogliamo raccogliere.

## La registrazione: lo strumento fondamentale

Tutto parte dalle uscite registrate. Quando premi **Pedala**, CicloAnts registra la traccia GPS:

- **viene salvata di continuo sul telefono**, così un crash o una chiusura del browser non fanno perdere l'uscita (al riavvio puoi riprenderla o concluderla);
- i punti GPS troppo imprecisi (oltre 30 m) vengono scartati;
- i tratti a velocità impossibili per una bici (oltre 60 km/h: salti GPS, auto, treno) vengono tagliati;
- puoi mettere in **pausa**: la traccia riprende come tratto separato, senza inventare il pezzo nel mezzo.

**La traccia non viene agganciata alle strade.** È una scelta voluta: se passi sul marciapiede, contromano su una via a senso unico, su una rampa o in un parco, è esattamente quell'informazione che serve. Agganciare la traccia alla carreggiata più vicina cancellerebbe le scorciatoie che le mappe ufficiali non conoscono.

A fine uscita decidi tu cosa farne:

- **Deposita feromoni**: la traccia diventa feromone condiviso, valutandola come *sconsigliata* (×0.5), *normale* (×1) o *ottima* (×1.5);
- **Tieni privata**: resta solo sul telefono, nessunə la vede;
- **Elimina**.

## Il deposito

Dopo il taglio per la privacy (vedi sotto), la traccia viene infittita (un punto ogni 4 m) e convertita nelle celle esagonali **H3** che attraversa, a risoluzione 12: esagoni con lato di circa 11 m, abbastanza piccoli da distinguere due vie parallele, un marciapiede o una rampa.

Ogni cella attraversata riceve:

```
τ(cella) ← τ(cella) + q
```

dove `q` è la valutazione dell'uscita (0.5, 1 o 1.5). Una stessa uscita conta **una sola volta** per cella: girare in tondo nello stesso isolato non gonfia il feromone.

### Il verso di percorrenza

Il feromone ricorda anche **in che verso** è stata attraversata ogni cella: uno degli 8 settori della rosa dei venti (nord, nord-est, est…), misurato su 20 m di traccia prima e dopo la cella, così il tremolio del GPS non conta. Serve perché una strada usata sempre in un verso non diventi un consiglio nel verso opposto: se torni dall'ufficio pedalando contromano su una via a senso unico, quella scia vale **solo per il ritorno**. All'andata la colonia non te la propone.

Una cella percorsa in entrambi i versi vale in entrambi. Le celle depositate prima che esistesse il verso valgono in entrambi i versi; per le uscite ancora salvate sul telefono, l'app manda il verso da sola una volta (il peso non cambia).

## L'evaporazione

Nella formula classica il feromone evapora a ogni istante:

```
τ(t) = τ(t₀) · (1 − ρ)^(ore trascorse)
```

Con `ρ = 0.001` all'ora, un tratto non più percorso si dimezza in circa **29 giorni** (ln 2 / 0.001 ≈ 693 ore). Così la mappa resta viva: un cantiere che chiude una ciclabile o una nuova pista aperta cambiano le tracce senza che nessunə debba intervenire.

Il server applica l'evaporazione nel modo corretto: quando arriva un nuovo passaggio, il peso vecchio viene **prima fatto decadere** fino ad oggi, e solo dopo si somma il nuovo contributo. Un tratto vecchio di un anno non torna "fresco" grazie a un solo passaggio.

> ⚠️ **Oggi l'evaporazione è spenta.** Siamo nella fase di costruzione della mappa: serve accumulare tracce ovunque, e con poche persone le zone pedalate di rado sparirebbero prima di essere confermate da altri. **Prima di andare in produzione va riaccesa** in due punti con lo stesso valore: `EVAPORATION_ENABLED` in `apps/web/src/core/pheromones.ts` e `EVAPORATION_PER_HOUR` in `backend/wrangler.toml`.

## La scelta del percorso

Quando chiedi un percorso da A a B, CicloAnts calcola fino a tre alternative con **BRouter**, che conosce le ciclabili di OpenStreetMap (profili *sicuro*, *equilibrato*, *veloce*), più una quarta: la **scia della colonia**.

BRouter non sa nulla dei feromoni: se nessuna delle sue proposte passa dalla strada più battuta, scegliere tra quelle non basta. La scia della colonia nasce così:

1. tra A e B si cerca il corridoio più conveniente su una griglia di celle da circa 70 m, dove attraversare una cella costa tanto meno quanto più è battuta (fino a un quinto di una cella vuota);
2. i tratti del corridoio che corrono sulla scia si percorrono **cella per cella sulle tracce stesse**, con le celle da 10 m: il percorso passa dove hanno pedalato le formiche, anche contromano, sul marciapiede o in un passaggio che le mappe non conoscono. Un navigatore stradale lì farebbe il giro dell'isolato;
3. solo i raccordi (dalla partenza alla scia, tra un tratto di scia e l'altro, dalla scia all'arrivo) li calcola BRouter.

In tutti e tre i passi conta solo il feromone depositato **nel verso in cui stai andando** (vedi [Il verso di percorrenza](#il-verso-di-percorrenza)); lo stesso vale per il punteggio feromoni qui sotto.

La scheda del percorso dice quanti km corrono sulle tracce: sono una proposta della colonia, non una garanzia, e la strada la valuti tu. Se la scia va contro un senso unico, la scheda lo dice con un avviso (⚠️ "circa 300 m contromano"): CicloAnts confronta i tratti sulla scia con i sensi unici di OpenStreetMap, chiedendoli a Overpass solo per le strade lungo le tracce della colonia. Non riceve né la tua posizione né la partenza o la destinazione. Le strade dove le bici possono andare nei due sensi non contano. Se la scia allunga di oltre il 60% rispetto al percorso più corto, non viene proposta.

Poi tutte le alternative si ordinano mescolando due criteri:

```
punteggio = (1 − α) · punteggio_distanza + α · punteggio_feromoni
```

- `punteggio_distanza` = distanza del percorso più corto / distanza di questo percorso (1 per il più corto);
- `punteggio_feromoni` = intensità media dei feromoni lungo il percorso (da 0 a 1);
- `α` è il cursore **Peso feromoni**: con α = 0 vince il più corto, con α = 1 vince quello più battuto dallɜ ciclistɜ. Il valore predefinito è 0.7, cioè fidarsi della colonia senza ignorare del tutto la distanza.

Il percorso calcolato corre sulla mezzeria della strada, mentre lɜ ciclistɜ possono essere passatɜ sul marciapiede o sulla corsia opposta. Per questo, per ogni punto del percorso, si guarda la cella e le sei celle vicine (tolleranza di circa 20 m).

## La mappa

- **Da vicino** (zoom alto) vedi le singole celle da 11 m: una fila di puntini colorati che segue esattamente dove sono passatɜ lɜ ciclistɜ, comprese le scorciatoie che non sono sulla mappa. Le celle pedalate quasi solo in un verso sono **pallini con la punta**, che indica il verso; quelle a doppio senso restano tonde.
- **Da lontano** le celle sono sommate in esagoni di circa 150 m, per vedere a colpo d'occhio le zone più battute. Avvicinandoti oltre la vista con cui si apre la mappa (poche strade sullo schermo) compaiono le celle vere.
- **Molto da lontano** (una regione o l'Italia intera) la mappa mostra le **zone mappate**: esagoni grandi, da circa 3, 8 o 22 km a seconda dello zoom, colorati con la stessa scala. Servono a vedere subito in quali città e zone la comunità pedala già. Il riassunto si aggiorna ogni 10 minuti.
- In **viola** sono disegnate le **piste ciclabili ufficiali** di OpenStreetMap (strade `highway=cycleway` o con `bicycle=designated`). Le corsie dipinte sulla carreggiata, purtroppo, non sono incluse nelle tile della mappa.

La scala dei feromoni va dall'azzurro al rosso, senza verde, così si legge anche con il daltonismo rosso-verde:

| Colore | Significato |
|---|---|
| 🔵 Azzurro | un solo passaggio: traccia appena tracciata |
| 🟡 Giallo | percorso discretamente usato |
| 🟠 Arancio | percorso molto popolare |
| 🔴 Rosso | il **percorso che massimizza la saggezza collettiva** |

La scala è **logaritmica e relativa** alla zona che stai guardando: il rosso corrisponde ai tratti più battuti del quadro (95° percentile, con un minimo di 8 passaggi). Così sia le vie con due passaggi sia quelle con duecento restano distinguibili, invece di diventare tutto rosso man mano che la comunità cresce. Da lontano ogni esagono riunisce le celle da 10 m che contiene, e un passaggio solo ne attraversa circa sette: per questo i colori degli esagoni contano i **passaggi** (il peso diviso per sette), non le celle, e una strada pedalata una volta sola resta azzurra anche lì.

## Il Formicaio: il lato gioco

Nella scheda **Formicaio** trovi le tue statistiche e la classifica delle formiche cicliste:

- **km depositati**, calcolati dal server dalle celle depositate (circa 16 m di percorso per cella), quindi non si possono "dichiarare";
- **uscite** depositate;
- **celle pioniere**: tratti in cui sei stata la prima formica a passare. È il ruolo dell'esploratrice nell'ACO, premia chi apre strade nuove e non solo chi ripete lo stesso giro.

Classifica totale e del mese. In classifica compare solo uno **pseudonimo** che scegli tu.

## Il tasto SOS: perché c'è

Chi pedala in città lo sa: lɜ ciclistɜ sono spesso oggetto di soprusi in strada. Insulti, sorpassi rasenti fatti apposta per spaventare, portiere aperte senza guardare, inseguimenti, aggressioni vere e proprie. A questo si somma il rischio di violenza a cui è espostə ogni giorno chi fa sport all'aperto: molestie, pedinamenti, aggressioni durante un allenamento o un rientro serale.

Per questo in modalità Pedala il tasto **SOS** è sempre a portata di pollice. Non è un accessorio: in certi momenti è un salvavita.

- **Si attiva tenendolo premuto 1,5 secondi**, così una buca o un urto sul manubrio non lo fanno partire per sbaglio, ma resta raggiungibile anche con i guanti.
- Mostra subito la **posizione in grande**, anche come **Plus Code**, calcolato sul telefono senza rete: un codice breve da dettare al 112.
- **📞 112**: un tocco per chiamare il numero unico di emergenza.
- **💬 SMS con la posizione** già scritto, verso la persona di fiducia che hai indicato nel Profilo.
- **🔊 Sirena / fischietto** e **💡 flash dello schermo**, per attirare l'attenzione e scoraggiare chi ti sta addosso.

Il contatto di emergenza è salvato **solo sul telefono**: il server non sa nulla di chi chiami né di dove sei quando premi SOS. L'app non chiama nessunə da sola, sei sempre tu a decidere. Ricordati di inserire il contatto prima di uscire.

## Privacy: anonimi davvero

- **Nessun account**: niente email, password o numero di telefono. La tua identità è una coppia di chiavi crittografiche (ECDSA P-256) generata sul telefono; la chiave privata non lascia mai il dispositivo. Puoi esportare un codice di recupero per cambiare telefono.
- **La traccia completa resta sul telefono.** Al server arrivano solo le celle attraversate, in ordine alfabetico (non cronologico), ciascuna con il suo verso di percorrenza (uno degli 8 settori della rosa dei venti): niente orari, niente velocità, niente sequenza del viaggio.
- **I primi e gli ultimi 300 m vengono tagliati** prima del deposito (regolabile da 100 a 800 m nel Profilo), così casa e ufficio non compaiono.
- Per le classifiche il server conserva per ogni pseudonimo **solo dei totali e dei record** (km, uscite, celle, celle pioniere, pedalata più lunga, velocità media migliore). Per la velocità, insieme alle celle arrivano il **tempo in movimento** e la **distanza** dell'uscita misurati dal telefono, mai orari, ordine o velocità punto per punto. Una media non plausibile rispetto alle celle non viene contata.
- **Registro dei depositi per 30 giorni**: per poter cancellare i feromoni finti di chi bara, il server ricorda per 30 giorni quali celle sono arrivate da quale profilo anonimo (solo le celle già tagliate, senza orari di passaggio né ordine). Dopo 30 giorni la riga viene cancellata e il deposito non è più collegabile a nessunə.
- **Nessun indirizzo IP salvato.** Per limitare i profili usa e getta il server conta quanti profili nuovi e quante celle arrivano ogni giorno dalla stessa rete, usando un'impronta cifrata che cambia ogni giorno: non permette di risalire all'IP né di collegare giorni diversi, e si cancella dopo 48 ore.
- Contatti SOS, bozze dei punti di interesse e storico delle uscite restano solo sul dispositivo.

## Contro gli abusi

La mappa è pubblica e chiunque può depositare feromoni, quindi qualcunə potrebbe provare a "disegnare" strade finte o a scalare la classifica. CicloAnts si difende senza chiedere dati personali:

- **Solo percorsi continui**: il server accetta celle che formano un tragitto, non macchie sparse sulla mappa.
- **Tetti giornalieri**: circa 100 km al giorno per profilo (32 km nelle prime 24 ore di un profilo nuovo), un tetto per rete e uno per tutta la colonia.
- **Moderazione**: un profilo che deposita feromoni finti può essere sospeso, e i suoi depositi degli ultimi 30 giorni vengono tolti dalla mappa e dalla classifica.

Se un tuo invio supera il tetto del giorno non va perso: resta in attesa sul telefono e parte il giorno dopo.
