/**
 * Avviso contromano per la scia della colonia: confronta i tratti sulla scia con i sensi unici di
 * OpenStreetMap. La scia segue dove la colonia ha pedalato davvero, e può andare contro il senso di
 * marcia: non lo si vieta (è una scelta di chi pedala), ma lo si dice.
 */
import { bearingDeg, haversineM } from './geo';
import { densify } from './track';
import type { LatLng } from './types';

/** Strada a senso unico, con i punti nel verso consentito. */
export interface OnewayWay {
  pts: LatLng[];
}

/** Distanza massima tra la scia e l'asse della strada perché la si consideri "su quella strada". */
const MAX_OFFSET_M = 10;
/** La scia deve correre lungo la strada (non attraversarla): scarto massimo tra le direzioni. */
const MAX_ALIGN_DEG = 35;

function angleDiff(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/** Distanza (m) di p dal segmento a–b, in un piano locale (va bene per pochi metri). */
function pointSegmentM(p: LatLng, a: LatLng, b: LatLng): number {
  const k = Math.cos((p.lat * Math.PI) / 180) * 111_320;
  const ax = (a.lng - p.lng) * k;
  const ay = (a.lat - p.lat) * 110_540;
  const bx = (b.lng - p.lng) * k;
  const by = (b.lat - p.lat) * 110_540;
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2)) : 0;
  return Math.hypot(ax + t * vx, ay + t * vy);
}

/** Metri della scia percorsi contro il senso di marcia di una strada a senso unico. */
export function contraflowMeters(trails: LatLng[][], ways: OnewayWay[]): number {
  if (ways.length === 0) return 0;
  // Segmenti delle strade con la loro direzione consentita
  const segs: Array<{ a: LatLng; b: LatLng; dir: number }> = [];
  for (const w of ways) {
    for (let i = 1; i < w.pts.length; i++) {
      if (haversineM(w.pts[i - 1], w.pts[i]) < 0.5) continue;
      segs.push({ a: w.pts[i - 1], b: w.pts[i], dir: bearingDeg(w.pts[i - 1], w.pts[i]) });
    }
  }
  let total = 0;
  for (const trail of trails) {
    const pts = densify(trail, 10);
    for (let i = 1; i < pts.length; i++) {
      const step = haversineM(pts[i - 1], pts[i]);
      if (step < 1) continue;
      const heading = bearingDeg(pts[i - 1], pts[i]);
      const mid = { lat: (pts[i - 1].lat + pts[i].lat) / 2, lng: (pts[i - 1].lng + pts[i].lng) / 2 };
      // La strada a senso unico più vicina che corre lungo la scia
      let best: { d: number; dir: number } | null = null;
      for (const s of segs) {
        const along = angleDiff(heading, s.dir);
        if (Math.min(along, 180 - along) > MAX_ALIGN_DEG) continue;
        const d = pointSegmentM(mid, s.a, s.b);
        if (d <= MAX_OFFSET_M && (!best || d < best.d)) best = { d, dir: s.dir };
      }
      if (best && angleDiff(heading, best.dir) > 90) total += step;
    }
  }
  return total;
}
