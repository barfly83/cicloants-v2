/**
 * Configurazione Capacitor per impacchettare CicloAnts v2 come APK Android gratuito
 * (senza Play Store, distribuibile via GitHub Releases / F-Droid).
 *
 * Per attivare la build nativa: vedi docs/android-apk.md
 */
const config = {
  appId: 'org.cicloants.app',
  appName: 'CicloAnts',
  webDir: 'dist',
  bundledWebRuntime: false,
  server: {
    androidScheme: 'https',
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#0f172a',
  },
};

export default config;
