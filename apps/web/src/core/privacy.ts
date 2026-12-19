import { latLngToCell } from 'h3-js';
import { haversineM } from './geo';
import type { LatLng } from './types';

/** Risoluzione H3 ~65 m di raggio medio: buon compromesso tra dettaglio stradale e privacy. */
export const PHEROMONE_H3_RES = 10;

/**
 * Taglia i primi e ultimi `trimMeters` di una traccia GPS (endpoint privacy)
 * per evitare di rivelare casa o luogo di lavoro dell'utente.
 */
export function trimTrackEndpoints(points: LatLng[], trimMeters = 300): LatLng[] {
  if (trimMeters <= 0) return points.slice();
  if (points.length < 3) return [];

  let startIdx = 0;
  let distFromStart = 0;
  while (startIdx < points.length - 1 && distFromStart < trimMeters) {
    distFromStart += haversineM(points[startIdx], points[startIdx + 1]);
    startIdx++;
  }

  let endIdx = points.length - 1;
  let distFromEnd = 0;
  while (endIdx > startIdx && distFromEnd < trimMeters) {
    distFromEnd += haversineM(points[endIdx], points[endIdx - 1]);
    endIdx--;
  }

  if (endIdx <= startIdx) return [];
  return points.slice(startIdx, endIdx + 1);
}

/**
 * Converte una traccia già "tagliata" in celle H3 uniche e ordinate in modo non sequenziale
 * (rimuove l'ordine temporale e riduce il rischio di ricostruzione del singolo viaggio).
 */
export function trackToAnonymizedCells(
  points: LatLng[],
  trimMeters = 300,
  resolution = PHEROMONE_H3_RES
): string[] {
  const safe = trimTrackEndpoints(points, trimMeters);
  if (safe.length === 0) return [];

  const unique = new Set<string>();
  for (const p of safe) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    if (p.lat < -85 || p.lat > 85 || p.lng < -180 || p.lng > 180) continue;
    unique.add(latLngToCell(p.lat, p.lng, resolution));
  }

  // Ordine lessicografico H3 invece dell'ordine cronologico della pedalata
  return Array.from(unique).sort();
}
