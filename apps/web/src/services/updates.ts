/**
 * Avviso "è uscito un APK nuovo" per l'app Android di sviluppo.
 * La CI pubblica ogni APK nella release "dev" con titolo "… (build N)", e N è anche il
 * versionCode dell'APK: basta confrontarlo con quello installato.
 */
import { isNativeApp } from './geoSource';

const RELEASE_API = 'https://api.github.com/repos/barfly83/cicloants-v2/releases/tags/dev';
export const RELEASE_PAGE = 'https://github.com/barfly83/cicloants-v2/releases/tag/dev';
const LAST_CHECK_KEY = 'cicloants.update.lastCheck';
/**
 * A ogni apertura o ritorno in primo piano, ma non più di una volta ogni 10 minuti
 * (l'API GitHub senza login concede 60 richieste/ora per rete).
 */
const CHECK_EVERY_MS = 10 * 60_000;

export interface UpdateInfo {
  installedBuild: number;
  latestBuild: number;
  apkUrl: string;
  publishedAt: string;
}

/** Build installata (versionCode), o null fuori dall'app Android. */
export async function installedBuild(): Promise<number | null> {
  if (!isNativeApp()) return null;
  const { App } = await import('@capacitor/app');
  const info = await App.getInfo();
  const n = Number(info.build);
  return Number.isFinite(n) ? n : null;
}

/**
 * Controlla se c'è un APK più nuovo di quello installato.
 * `force` ignora l'intervallo minimo (pulsante "Controlla aggiornamenti").
 */
export async function checkForUpdate(force = false): Promise<UpdateInfo | null> {
  const installed = await installedBuild();
  if (installed === null) return null;
  if (!force) {
    const last = Number(localStorage.getItem(LAST_CHECK_KEY) || 0);
    if (Date.now() - last < CHECK_EVERY_MS) return null;
  }
  localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));

  const res = await fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`GitHub non risponde (${res.status})`);
  const rel = (await res.json()) as {
    name?: string;
    published_at?: string;
    assets?: Array<{ name: string; browser_download_url: string }>;
  };
  const m = /build\s+(\d+)/i.exec(rel.name || '');
  const apk = rel.assets?.find((a) => a.name.endsWith('.apk'));
  if (!m || !apk) return null;
  const latest = Number(m[1]);
  if (latest <= installed) return null;
  return {
    installedBuild: installed,
    latestBuild: latest,
    apkUrl: apk.browser_download_url,
    publishedAt: rel.published_at || '',
  };
}

/** Apre il download dell'APK nel browser del telefono (poi si tocca il file per installarlo). */
export async function openApkDownload(url: string): Promise<void> {
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({ url });
}
