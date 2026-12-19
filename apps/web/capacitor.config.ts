/**
 * Configurazione Capacitor: impacchetta la PWA CicloAnts come app Android (APK libero, senza Play Store).
 * L'app nativa serve soprattutto per registrare le uscite in BACKGROUND (schermo spento) tramite
 * un servizio in primo piano con notifica fissa. Vedi docs/android-apk.md.
 */
const config = {
  appId: 'org.cicloants.app',
  appName: 'CicloAnts',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#0f172a',
    // Richiesto da @capacitor-community/background-geolocation: senza, Android interrompe
    // gli aggiornamenti di posizione dopo ~5 minuti in background.
    useLegacyBridge: true,
  },
};

export default config;
