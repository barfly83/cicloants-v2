# App Android (Capacitor)

La PWA funziona nel browser, ma **nel browser il GPS si ferma a schermo spento**: Android congela le pagine web in background. L'app Android serve soprattutto a registrare le uscite anche con lo schermo spento, tramite un **servizio in primo piano** con la notifica fissa "CicloAnts sta registrando la tua uscita".

## Installare (sviluppo)

1. Dal telefono apri **https://github.com/barfly83/cicloants-v2/releases/tag/dev**
2. Scarica **CicloAnts-dev.apk** e aprilo. La prima volta Android chiede di consentire l'installazione da browser o file manager.
3. Al primo **Pedala** concedi la posizione ("Mentre usi l'app") e le notifiche.
4. Se il telefono interrompe la registrazione a schermo spento: *Impostazioni → App → CicloAnts → Batteria → Senza restrizioni*. Alcune marche (Xiaomi, Huawei, Samsung) sono particolarmente aggressive: vedi [dontkillmyapp.com](https://dontkillmyapp.com/).

Per **aggiornare** basta scaricare e installare di nuovo l'APK: si installa sopra la versione precedente e le uscite salvate restano, perché ogni build è firmata con la stessa chiave.

L'APK di sviluppo è una build *debug*: puoi ispezionare la WebView da Chrome sul computer (`chrome://inspect`) con il telefono collegato via USB.

## Come viene costruito

A ogni push su `main`, il job `android` di [`.github/workflows/ci-deploy.yml`](../.github/workflows/ci-deploy.yml):

1. prende la PWA compilata (`apps/web/dist`);
2. `npx cap sync android` la copia nel progetto nativo `apps/web/android`;
3. `./gradlew assembleDebug`, con `VERSION_CODE` = numero dell'esecuzione;
4. pubblica `CicloAnts-dev.apk` nella release `dev`, ricreata a ogni build.

### Firma

Android aggiorna un'app solo se il nuovo APK ha **la stessa firma**. La chiave:

- è stata generata una volta, ed è conservata **fuori dal repository** (`~/.config/cicloants/cicloants-android.jks` e relativa password sul computer di sviluppo: tienine una copia di sicurezza);
- arriva alla CI dai secret del repository: `ANDROID_KEYSTORE_BASE64` (il file `.jks` in base64) e `ANDROID_KEYSTORE_PASSWORD`.

Senza i secret la CI produce comunque un APK, firmato con una chiave temporanea: funziona, ma ogni aggiornamento richiede di disinstallare (perdendo le uscite salvate sul telefono).

Per caricare i secret:

```bash
base64 -w0 ~/.config/cicloants/cicloants-android.jks | gh secret set ANDROID_KEYSTORE_BASE64 -R barfly83/cicloants-v2
gh secret set ANDROID_KEYSTORE_PASSWORD -R barfly83/cicloants-v2 < ~/.config/cicloants/cicloants-android.password
```

## Compilare in locale (facoltativo)

Requisiti: Android Studio (SDK Android + Java 17).

```bash
npm run android:sync          # build PWA + copia nel progetto Android
cd apps/web && npx cap open android
```

## Parti native rilevanti

- `capacitor.config.ts` → `android.useLegacyBridge: true`, richiesto dal plugin: senza, Android interrompe gli aggiornamenti di posizione dopo ~5 minuti in background.
- Permessi (uniti dal plugin): posizione precisa, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION` (Android 14+), `POST_NOTIFICATIONS` (Android 13+, richiesto all'avvio della registrazione).
- `res/drawable/ic_tracking.xml` → icona monocromatica della notifica. Con un'icona raster, secondo la documentazione del plugin, la notifica si comporta in modo anomalo.
- `apps/web/src/services/geoSource.ts` → sceglie il GPS nativo in background (app) o `navigator.geolocation` (browser).

## Avviso di aggiornamento

All'apertura (e quando torna in primo piano, al massimo ogni 10 minuti) l'app legge dalla API di GitHub il titolo della release `dev`, che contiene `(build N)`. Se N è maggiore del `versionCode` installato, propone di scaricare il nuovo APK. Da **Profilo → App** si può controllare a mano. Il formato del titolo è fissato in `.github/workflows/ci-deploy.yml`: se cambia, l'avviso smette di funzionare.

## Batteria

- **Schermo**: è la voce che consuma di più. Nelle uscite libere l'app lo lascia spegnere (la registrazione continua lo stesso); lo tiene acceso solo quando navighi un percorso. Si può cambiare in Profilo → *Schermo in Pedala*.
- **A schermo spento** l'app registra solo la traccia: mappa, numeri e controlli di rete si fermano e riprendono quando riaccendi lo schermo.
- La traccia in corso viene salvata ogni 20 secondi e appena lo schermo si spegne, così un'eventuale chiusura forzata non fa perdere l'uscita.
- Da fermi (semaforo) la mappa non si muove inseguendo il "tremolio" del GPS.
- Il GPS resta comunque acceso per tutta l'uscita: è il prezzo della registrazione.
