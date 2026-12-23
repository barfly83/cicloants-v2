import { latLngToCell } from 'h3-js';
import { bearingDeg, haversineM } from './geo';
import { densify } from './track';
import type { LatLng } from './types';

/**
 * Risoluzione H3 dei feromoni: res 12 ≈ esagoni con lato ~11 m.
 * Abbastanza fine da distinguere due vie parallele, un marciapiede o una rampa,
 * senza agganciare la traccia alla rete stradale ufficiale.
 */
export const PHEROMONE_H3_RES = 12;
/** Risoluzione aggregata per le viste da lontano (lato ~76 m). */
export const PHEROMONE_COARSE_RES = 10;
/** Passo di interpolazione: < lato cella, così una traccia continua non lascia buchi. */
const DENSIFY_STEP_M = 4;

/**
 * Taglia i primi e ultimi `trimMeters` di una traccia GPS (endpoint privacy)
 * per evitare di rivelare casa o luogo di lavoro di chi pedala.
 */
export function trimTrackEndpoints(points: LatLng[], trimMeters = 300): LatLng[] {
  const out = trimSegmentsEndpoints([points], trimMeters);
  return out.length === 1 ? out[0] : out.flat();
}

/**
 * Come `trimTrackEndpoints` ma su una traccia spezzata in più tratti (pause, buchi GPS):
 * taglia `trimMeters` dall'inizio del primo tratto e dalla fine dell'ultimo,
 * misurando la distanza lungo il percorso effettivo.
 */
export function trimSegmentsEndpoints(segments: LatLng[][], trimMeters = 300): LatLng[][] {
  const segs = segments.filter((s) => s.length >= 2);
  if (segs.length === 0) return [];
  if (trimMeters <= 0) return segs.map((s) => s.slice());

  const totalPts = segs.reduce((n, s) => n + s.length, 0);
  if (totalPts < 3) return [];

  // Inizio
  let result = segs.map((s) => s.slice());
  let remaining = trimMeters;
  while (result.length > 0 && remaining > 0) {
    const seg = result[0];
    let i = 0;
    while (i < seg.length - 1 && remaining > 0) {
      remaining -= haversineM(seg[i], seg[i + 1]);
      i++;
    }
    if (remaining > 0) {
      result.shift();
    } else {
      result[0] = seg.slice(i);
    }
  }

  // Fine
  remaining = trimMeters;
  while (result.length > 0 && remaining > 0) {
    const seg = result[result.length - 1];
    let j = seg.length - 1;
    while (j > 0 && remaining > 0) {
      remaining -= haversineM(seg[j], seg[j - 1]);
      j--;
    }
    if (remaining > 0) {
      result.pop();
    } else {
      result[result.length - 1] = seg.slice(0, j + 1);
    }
  }

  return result.filter((s) => s.length >= 2);
}

/**
 * Converte una traccia (o i suoi tratti) in celle H3 uniche, dopo il taglio privacy.
 * L'output è ordinato lessicograficamente: si perde l'ordine temporale della pedalata.
 */
export function trackToAnonymizedCells(
  input: LatLng[] | LatLng[][],
  trimMeters = 300,
  resolution = PHEROMONE_H3_RES
): string[] {
  const segments: LatLng[][] = isSegmentList(input) ? input : [input];
  const safe = trimSegmentsEndpoints(segments, trimMeters);
  if (safe.length === 0) return [];

  const unique = new Set<string>();
  for (const seg of safe) {
    for (const p of densify(seg, DENSIFY_STEP_M)) {
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
      if (p.lat < -85 || p.lat > 85 || p.lng < -180 || p.lng > 180) continue;
      unique.add(latLngToCell(p.lat, p.lng, resolution));
    }
  }

  return Array.from(unique).sort();
}

/** Direzioni di percorrenza: 8 settori da 45° (0 = nord, 2 = est, 4 = sud, 6 = ovest). */
export const DIRECTION_BINS = 8;

export function headingToBin(deg: number): number {
  return ((Math.round(deg / 45) % DIRECTION_BINS) + DIRECTION_BINS) % DIRECTION_BINS;
}

/** Distanza tra due settori (0..4): 0 stesso verso, 4 verso opposto. */
export function binDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % DIRECTION_BINS;
  return Math.min(d, DIRECTION_BINS - d);
}

/**
 * Come `trackToAnonymizedCells`, ma con il verso di percorrenza: per ogni cella una maschera di bit
 * dei settori in cui è stata attraversata (bit k = settore k; 0 = verso sconosciuto).
 * Serve perché una strada pedalata solo in un verso (es. un contromano) non venga proposta
 * nell'altro. Il verso si misura su ±20 m di traccia, così il tremolio del GPS non conta.
 * Se nella stessa uscita una cella è percorsa in versi opposti (andata e ritorno) ha due bit;
 * settori vicini (incertezza in curva) valgono come uno solo, il più frequente.
 * Le celle restano in ordine alfabetico: niente sequenza del viaggio.
 */
export function trackToDirectedCells(
  input: LatLng[] | LatLng[][],
  trimMeters = 300,
  resolution = PHEROMONE_H3_RES
): { cells: string[]; dirs: number[] } {
  const segments: LatLng[][] = isSegmentList(input) ? input : [input];
  const safe = trimSegmentsEndpoints(segments, trimMeters);
  const counts = new Map<string, number[]>();
  for (const seg of safe) {
    const pts = densify(seg, DENSIFY_STEP_M).filter(
      (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 85 && Math.abs(p.lng) <= 180
    );
    for (let i = 0; i < pts.length; i++) {
      const h = latLngToCell(pts[i].lat, pts[i].lng, resolution);
      let c = counts.get(h);
      if (!c) {
        c = new Array(DIRECTION_BINS).fill(0);
        counts.set(h, c);
      }
      const a = pts[Math.max(0, i - 5)];
      const b = pts[Math.min(pts.length - 1, i + 5)];
      if (haversineM(a, b) >= 8) c[headingToBin(bearingDeg(a, b))]++;
    }
  }

  const cells = Array.from(counts.keys()).sort();
  const dirs = cells.map((h) => {
    const c = counts.get(h)!;
    const order = c
      .map((n, bin) => ({ n, bin }))
      .filter((x) => x.n > 0)
      .sort((x, y) => y.n - x.n);
    const chosen: number[] = [];
    for (const { n, bin } of order) {
      if (chosen.length === 0) chosen.push(bin);
      else if (n >= 2 && chosen.every((k) => binDistance(k, bin) >= 3)) chosen.push(bin);
    }
    return chosen.reduce((m, k) => m | (1 << k), 0);
  });
  return { cells, dirs };
}

function isSegmentList(input: LatLng[] | LatLng[][]): input is LatLng[][] {
  return input.length > 0 && Array.isArray(input[0]);
}
