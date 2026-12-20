import { haversineM } from './geo';
import type { LatLng, TrackPoint } from './types';

/** Fix GPS più imprecisi di così vengono scartati (urbano: 5–15 m tipici, >30 m = rumore). */
export const MAX_ACCURACY_M = 30;
/** Oltre questa velocità tra due fix il tratto non è una bici (salto GPS, auto, treno). */
export const MAX_BIKE_SPEED_KMH = 60;
/** Pause più lunghe di così, con spostamento significativo, spezzano la traccia. */
const GAP_BREAK_SEC = 90;
const GAP_BREAK_M = 250;
/** Dopo N fix consecutivi "impossibili" si riparte da lì con un tratto nuovo (es. scesi dal treno). */
const MAX_CONSECUTIVE_REJECTS = 3;

/**
 * Pulisce una traccia registrata e la divide in tratti continui (segmenti).
 * NON aggancia i punti alla rete stradale: marciapiedi, contromano, rampe e scorciatoie
 * sono esattamente l'informazione che CicloAnts vuole raccogliere.
 */
export function cleanTrack(points: TrackPoint[]): LatLng[][] {
  const segments: LatLng[][] = [];
  let current: TrackPoint[] = [];
  let rejects = 0;

  const flush = () => {
    if (current.length >= 2) segments.push(current.map(({ lat, lng }) => ({ lat, lng })));
    current = [];
  };

  for (const p of points) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    if (p.accuracyM != null && p.accuracyM > MAX_ACCURACY_M) continue;

    if (p.segmentStart) flush();

    const last = current[current.length - 1];
    if (!last) {
      current.push(p);
      rejects = 0;
      continue;
    }

    const d = haversineM(last, p);
    const dt = Math.max(0.001, (p.ts - last.ts) / 1000);
    const speedKmh = (d / dt) * 3.6;

    if (dt > GAP_BREAK_SEC && d > GAP_BREAK_M) {
      flush();
      current.push(p);
      rejects = 0;
      continue;
    }

    if (speedKmh > MAX_BIKE_SPEED_KMH) {
      rejects++;
      if (rejects >= MAX_CONSECUTIVE_REJECTS) {
        flush();
        current.push(p);
        rejects = 0;
      }
      continue;
    }

    rejects = 0;
    current.push(p);
  }
  flush();
  return segments;
}

export interface TrackStats {
  distanceM: number;
  movingTimeSec: number;
  elapsedSec: number;
  avgSpeedKmh: number;
}

/** Statistiche dell'uscita calcolate sulla traccia ripulita. */
export function trackStats(points: TrackPoint[]): TrackStats {
  const segments = cleanTrack(points);
  let distanceM = 0;
  for (const seg of segments) distanceM += polylineLength(seg);

  let movingTimeSec = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (b.segmentStart) continue;
    const dt = (b.ts - a.ts) / 1000;
    if (dt <= 0 || dt > 60) continue;
    const v = (haversineM(a, b) / dt) * 3.6;
    if (v >= 2 && v <= MAX_BIKE_SPEED_KMH) movingTimeSec += dt;
  }

  const elapsedSec = points.length > 1 ? (points[points.length - 1].ts - points[0].ts) / 1000 : 0;
  const avgSpeedKmh = movingTimeSec > 0 ? (distanceM / movingTimeSec) * 3.6 : 0;
  return { distanceM, movingTimeSec, elapsedSec, avgSpeedKmh };
}

export function polylineLength(pts: LatLng[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversineM(pts[i - 1], pts[i]);
  return d;
}

/** Inserisce punti intermedi ogni `stepM` metri, così la traccia non salta celle H3. */
export function densify(pts: LatLng[], stepM: number): LatLng[] {
  if (pts.length < 2) return pts.slice();
  const out: LatLng[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const d = haversineM(a, b);
    const n = Math.floor(d / stepM);
    for (let k = 1; k <= n; k++) {
      const t = (k * stepM) / d;
      if (t >= 1) break;
      out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t });
    }
    out.push(b);
  }
  return out;
}

export interface SpeedSample {
  lat: number;
  lng: number;
  ts: number;
  accuracyM?: number;
}

/**
 * Velocità (km/h) dalle ultime posizioni, quando il GPS non la fornisce o non è affidabile.
 * Al chiuso o da fermi la posizione "salta" di decine di metri in un istante: tra due fix
 * vicini ne verrebbero 200+ km/h. Per questo:
 * - si usano solo fix con precisione ≤ MAX_ACCURACY_M;
 * - si misura su una finestra di almeno 3 s (fino a 10 s);
 * - uno spostamento più piccolo dell'incertezza dei due fix vale "fermo";
 * - oltre MAX_BIKE_SPEED_KMH è rumore, non velocità.
 */
export function estimateSpeedKmh(samples: SpeedSample[]): number {
  const good = samples.filter((s) => (s.accuracyM ?? 0) <= MAX_ACCURACY_M);
  if (good.length < 2) return 0;
  const last = good[good.length - 1];
  let first: SpeedSample | null = null;
  for (let i = good.length - 2; i >= 0; i--) {
    const dt = (last.ts - good[i].ts) / 1000;
    if (dt > 10) break;
    first = good[i];
    if (dt >= 3) break;
  }
  if (!first) return 0;
  const dt = (last.ts - first.ts) / 1000;
  if (dt < 3) return 0;
  const d = haversineM(first, last);
  const noise = Math.max(first.accuracyM ?? 10, last.accuracyM ?? 10);
  if (d < noise) return 0;
  const kmh = (d / dt) * 3.6;
  return kmh > MAX_BIKE_SPEED_KMH ? 0 : kmh;
}
