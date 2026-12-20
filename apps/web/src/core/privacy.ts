import { latLngToCell } from 'h3-js';
import { haversineM } from './geo';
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

function isSegmentList(input: LatLng[] | LatLng[][]): input is LatLng[][] {
  return input.length > 0 && Array.isArray(input[0]);
}
