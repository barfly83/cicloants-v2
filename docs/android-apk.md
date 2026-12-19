# Generare l'APK Android gratuito (Capacitor)

CicloAnts v2 è una PWA offline-first già pronta per essere impacchettata come app Android tramite **Capacitor**, evitando i costi del Play Store e di App Store.

## Requisiti
- Node.js 18+
- Android Studio (con SDK Android e Java 17)

## Comandi (dalla cartella `apps/web`)

```bash
# 1. Compila la PWA
npm run build

# 2. Installa Capacitor e genera il progetto Android
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap add android
npx cap sync android

# 3. Apri in Android Studio per generare l'APK (debug o firmato release)
npx cap open android
```

## Permessi Android da abilitare in `android/app/src/main/AndroidManifest.xml`
- `ACCESS_FINE_LOCATION` e `ACCESS_COARSE_LOCATION` (navigazione GPS)
- `INTERNET` (tile mappa, routing BRouter, radio, sync backend)
- `VIBRATE` (feedback tattile quando si salva un POI al volo)
- `WAKE_LOCK` (schermo acceso sul manubrio)

## Distribuzione libera
Carica l'APK firmato nelle **GitHub Releases** di `cicloants-v2` (o proponi la build riproducibile su **F-Droid**).
