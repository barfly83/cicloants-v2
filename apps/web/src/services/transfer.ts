/**
 * Trasferimento del profilo tra dispositivi (QR) e backup completo su file.
 * Niente account: il profilo è la chiave anonima, e si sposta solo se lo decide chi pedala.
 */
import qrcode from 'qrcode-generator';
import type { AppSettings, PoiDraft, RideRecord } from '../core/types';
import { isNativeApp } from './geoSource';

// ── QR ──────────────────────────────────────────────────────────────

/** SVG del QR (correzione d'errore bassa: il codice è lungo e va letto da uno schermo). */
export function qrSvg(text: string): string {
  const qr = qrcode(0, 'L');
  qr.addData(text, 'Byte');
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}

interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}
declare global {
  interface Window {
    BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
  }
}

/**
 * Inquadra un QR con la fotocamera posteriore dentro `video`.
 * Restituisce il testo letto; `signal` interrompe la scansione.
 */
export async function scanQr(video: HTMLVideoElement, signal: AbortSignal): Promise<string> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' } },
    audio: false,
  });
  const stop = () => stream.getTracks().forEach((t) => t.stop());
  signal.addEventListener('abort', stop, { once: true });
  try {
    video.srcObject = stream;
    video.setAttribute('playsinline', 'true');
    await video.play();

    let detector: BarcodeDetectorLike | null = null;
    if (window.BarcodeDetector) {
      try {
        detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        detector = null;
      }
    }
    const jsQR = detector ? null : (await import('jsqr')).default;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    while (!signal.aborted) {
      await new Promise((r) => setTimeout(r, 200));
      if (video.readyState < 2 || !video.videoWidth) continue;
      if (detector) {
        const found = await detector.detect(video).catch(() => []);
        if (found[0]?.rawValue) return found[0].rawValue;
      } else if (jsQR) {
        // Ridotto a ~640 px: abbastanza per un QR a schermo, leggero per il telefono
        const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (code?.data) return code.data;
      }
    }
    throw new DOMException('Scansione annullata', 'AbortError');
  } finally {
    stop();
    video.srcObject = null;
  }
}

// ── Backup completo ─────────────────────────────────────────────────

export const BACKUP_KIND = 'cicloants-backup';

export interface BackupFile {
  kind: typeof BACKUP_KIND;
  version: 1;
  exportedAt: string;
  /** Codice di recupero CA2-… (contiene la chiave privata). */
  identityCode: string;
  alias: string;
  settings: Partial<AppSettings>;
  rides: RideRecord[];
  poiDrafts: PoiDraft[];
}

export function buildBackup(
  identityCode: string,
  alias: string,
  settings: AppSettings,
  rides: RideRecord[],
  poiDrafts: PoiDraft[]
): BackupFile {
  return {
    kind: BACKUP_KIND,
    version: 1,
    exportedAt: new Date().toISOString(),
    identityCode,
    alias,
    settings,
    rides,
    poiDrafts,
  };
}

export function parseBackup(text: string): BackupFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Il file non è un backup di CicloAnts.');
  }
  const b = data as Partial<BackupFile>;
  if (b?.kind !== BACKUP_KIND || b.version !== 1 || !Array.isArray(b.rides)) {
    throw new Error('Il file non è un backup di CicloAnts.');
  }
  return {
    kind: BACKUP_KIND,
    version: 1,
    exportedAt: String(b.exportedAt || ''),
    identityCode: String(b.identityCode || ''),
    alias: String(b.alias || ''),
    settings: b.settings && typeof b.settings === 'object' ? b.settings : {},
    rides: b.rides.filter((r) => r && typeof r.id === 'string' && Array.isArray(r.points)),
    poiDrafts: Array.isArray(b.poiDrafts) ? b.poiDrafts.filter((p) => p && typeof p.id === 'string') : [],
  };
}

/**
 * Prepara le uscite del backup per questo dispositivo: salta quelle già presenti e
 * rimette "da decidere" quelle in coda di deposito, così la stessa uscita non viene
 * depositata due volte (dal vecchio e dal nuovo dispositivo).
 */
export function ridesToMerge(backupRides: RideRecord[], existingIds: Set<string>): RideRecord[] {
  return backupRides
    .filter((r) => !existingIds.has(r.id))
    .map((r) => {
      if (r.status !== 'pending') return r;
      const copy: RideRecord = { ...r, status: 'review' };
      delete copy.pendingCells;
      delete copy.pendingDirs;
      return copy;
    });
}

// ── Salvataggio file: download nel browser, condivisione nell'app Android ──

export async function saveTextFile(filename: string, content: string, mime: string): Promise<void> {
  if (isNativeApp()) {
    // Nella WebView Android i download non funzionano: si scrive in cache e si apre "Condividi"
    // (Drive, Files, Telegram, email…).
    const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'),
      import('@capacitor/share'),
    ]);
    const written = await Filesystem.writeFile({
      path: filename,
      data: content,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({ title: filename, url: written.uri, dialogTitle: 'Salva o invia il file' });
    return;
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
