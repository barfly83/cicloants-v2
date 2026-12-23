import { Capacitor, registerPlugin } from '@capacitor/core';
import type { BackgroundGeolocationPlugin } from '@capacitor-community/background-geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';

export interface GeoFix {
  lat: number;
  lng: number;
  accuracyM: number | null;
  speedMs: number | null;
  headingDeg: number | null;
  ts: number;
}

export type StopWatching = () => void;

/** true quando gira dentro l'app Android (Capacitor), false nel browser / PWA. */
export const isNativeApp = (): boolean => Capacitor.isNativePlatform();

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

/**
 * Sorgente di posizione GPS continua.
 * - App Android: servizio in primo piano con notifica fissa → registra anche a schermo spento
 *   o con un'altra app aperta.
 * - Browser/PWA: `navigator.geolocation` → funziona solo con lo schermo acceso e l'app in primo piano
 *   (per questo in ride mode si tiene attivo il wake lock).
 */
export async function watchPosition(
  onFix: (fix: GeoFix) => void,
  onError: (message: string) => void
): Promise<StopWatching> {
  if (isNativeApp()) {
    // Android 13+: senza permesso notifiche la notifica fissa del servizio non compare
    // (la registrazione funziona lo stesso, ma non si vedrebbe che è attiva).
    try {
      const perm = await LocalNotifications.checkPermissions();
      if (perm.display !== 'granted') await LocalNotifications.requestPermissions();
    } catch {
      // Plugin non disponibile: si prosegue comunque
    }
    const id = await BackgroundGeolocation.addWatcher(
      {
        backgroundTitle: 'CicloAnts sta registrando la tua uscita',
        backgroundMessage: 'Tocca per tornare all’app. La traccia resta sul telefono finché non decidi tu.',
        requestPermissions: true,
        stale: false,
        distanceFilter: 3,
      },
      (loc, err) => {
        if (err) {
          if (err.code === 'NOT_AUTHORIZED') {
            onError('Permesso posizione negato: aprilo nelle impostazioni dell’app.');
            void BackgroundGeolocation.openSettings().catch(() => {});
          } else {
            onError(`Errore GPS: ${err.message}`);
          }
          return;
        }
        if (!loc) return;
        onFix({
          lat: loc.latitude,
          lng: loc.longitude,
          accuracyM: Number.isFinite(loc.accuracy) ? loc.accuracy : null,
          speedMs: loc.speed ?? null,
          headingDeg: loc.bearing ?? null,
          ts: loc.time ?? Date.now(),
        });
      }
    );
    return () => {
      void BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
    };
  }

  if (!('geolocation' in navigator)) {
    onError('Geolocalizzazione non supportata su questo dispositivo.');
    return () => {};
  }

  const msgs: Record<number, string> = {
    1: 'Permesso posizione negato: abilitalo nelle impostazioni del browser.',
    2: 'GPS non disponibile: controlla che la posizione sia attiva.',
    3: 'Segnale GPS debole, continuo a provare...',
  };
  const watchId = navigator.geolocation.watchPosition(
    (pos) =>
      onFix({
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracyM: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
        speedMs: pos.coords.speed,
        headingDeg: pos.coords.heading,
        ts: pos.timestamp || Date.now(),
      }),
    (err) => onError(msgs[err.code] || `Errore GPS: ${err.message}`),
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 }
  );
  return () => navigator.geolocation.clearWatch(watchId);
}

/** iPhone o iPad nel browser (gli iPad recenti si presentano come Mac, ma con il touch). */
export const isIOS = (): boolean =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** La pagina è stata aperta dalla schermata Home (a tutto schermo, come un'app). */
export const isStandalone = (): boolean =>
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
