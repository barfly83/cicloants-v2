import type { LatLng } from './types';

const EARTH_RADIUS_M = 6371000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Distanza Haversine in metri tra due coordinate. */
export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLng = (b.lng - a.lng) * DEG2RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(a.lat * DEG2RAD) * Math.cos(b.lat * DEG2RAD) * sinLng * sinLng;
  return EARTH_RADIUS_M * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Rotta (bearing) iniziale in gradi [0, 360) da `a` verso `b`. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const dLng = (b.lng - a.lng) * DEG2RAD;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * RAD2DEG) + 360) % 360;
}

/** Differenza angolare con segno in [-180, 180]. */
export function angleDeltaDeg(fromDeg: number, toDeg: number): number {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

/** Interpolazione angolare fluida (evita salti 359° -> 1°). */
export function lerpAngleDeg(current: number, target: number, t: number): number {
  return (current + angleDeltaDeg(current, target) * t + 360) % 360;
}

/** Distanza minima di un punto da una polilinea, con punto agganciato (snap). */
export function snapToPolyline(
  point: LatLng,
  polyline: LatLng[]
): { distanceM: number; index: number; snapped: LatLng } {
  if (polyline.length === 0) {
    return { distanceM: Infinity, index: 0, snapped: point };
  }
  if (polyline.length === 1) {
    return { distanceM: haversineM(point, polyline[0]), index: 0, snapped: polyline[0] };
  }

  let bestDist = Infinity;
  let bestIdx = 0;
  let bestPt = polyline[0];

  const cosLat = Math.cos(point.lat * DEG2RAD);
  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];

    const dx = (b.lng - a.lng) * cosLat;
    const dy = b.lat - a.lat;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
      t = (((point.lng - a.lng) * cosLat) * dx + (point.lat - a.lat) * dy) / lenSq;
      t = Math.max(0, Math.min(1, t));
    }

    const proj: LatLng = {
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
    };
    const d = haversineM(point, proj);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
      bestPt = proj;
    }
  }

  return { distanceM: bestDist, index: bestIdx, snapped: bestPt };
}

/** Formatta distanza in modo leggibile dal manubrio. */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const totalMin = Math.round(seconds / 60);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${m.toString().padStart(2, '0')}m`;
}

/**
 * Codifica offline in Plus Code (Open Location Code, 10 caratteri ≈ 14×14 m).
 * Utilissimo per dettare la posizione al 112 senza connessione dati.
 */
const OLC_ALPHABET = '23456789CFGHJMPQRVWX';
export function encodePlusCode(lat: number, lng: number): string {
  let clampedLat = Math.max(-90, Math.min(90, lat));
  if (clampedLat === 90) clampedLat -= 0.000125;

  let normLng = lng;
  while (normLng < -180) normLng += 360;
  while (normLng >= 180) normLng -= 360;

  let latVal = Math.floor((clampedLat + 90) * 8000);
  let lngVal = Math.floor((normLng + 180) * 8000);

  const code = new Array<string>(10);
  for (let i = 4; i >= 0; i--) {
    code[i * 2] = OLC_ALPHABET[latVal % 20];
    code[i * 2 + 1] = OLC_ALPHABET[lngVal % 20];
    latVal = Math.floor(latVal / 20);
    lngVal = Math.floor(lngVal / 20);
  }
  return `${code.slice(0, 8).join('')}+${code.slice(8).join('')}`;
}
