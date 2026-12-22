import { cellToLatLng, cellToParent, getResolution, gridDisk, gridDiskDistances, latLngToCell } from 'h3-js';
import { PHEROMONE_H3_RES } from './privacy';
import { densify } from './track';
import type { LatLng, PheromoneCell, PlannedRoute } from './types';

/**
 * ⚠️ EVAPORAZIONE SPENTA (fase di costruzione della mappa).
 *
 * In questa fase vogliamo accumulare tracce su tutta la mappa: se i feromoni evaporassero,
 * le zone pedalate poco spesso sparirebbero prima che la comunità sia abbastanza numerosa.
 *
 * PRIMA DI ANDARE IN PRODUZIONE va riaccesa in DUE punti, con lo stesso valore:
 *   1. qui:  EVAPORATION_ENABLED = true
 *   2. backend/wrangler.toml:  EVAPORATION_PER_HOUR = "0.001"
 * Vedi anche docs/teoria.md § "Evaporazione".
 */
export const EVAPORATION_ENABLED = false;

/** ρ orario: 0.001/h ⇒ il feromone si dimezza in ~29 giorni (ln 2 / 0.001 ≈ 693 h). */
export const EVAPORATION_PER_HOUR = 0.001;

/**
 * Peso effettivo di una cella. `weight` è il valore al momento `updatedAt`
 * (il server fa decadere il vecchio peso PRIMA di sommare un nuovo passaggio),
 * quindi qui basta far decadere dall'ultimo aggiornamento a oggi.
 */
export function decayedWeight(cell: PheromoneCell, nowMs = Date.now()): number {
  if (!EVAPORATION_ENABLED) return cell.weight;
  const ageHours = Math.max(0, (nowMs - cell.updatedAt) / 3_600_000);
  return cell.weight * Math.pow(1 - EVAPORATION_PER_HOUR, ageHours);
}

/** Valore di riferimento per la scala colori: 95° percentile dei pesi visibili (min 8 passaggi). */
export const MIN_INTENSITY_REFERENCE = 8;

export function intensityReference(weights: number[]): number {
  if (weights.length === 0) return MIN_INTENSITY_REFERENCE;
  const sorted = weights.slice().sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return Math.max(MIN_INTENSITY_REFERENCE, p95);
}

/**
 * Intensità normalizzata 0..1 su scala logaritmica relativa al riferimento.
 * Logaritmica perché i passaggi seguono una distribuzione molto squilibrata
 * (poche vie frequentatissime, molte vie con 1–2 passaggi): così entrambe restano leggibili.
 */
export function normalizeIntensity(weight: number, reference: number): number {
  if (weight <= 0) return 0;
  return Math.max(0, Math.min(1, Math.log1p(weight) / Math.log1p(reference)));
}

/** Somma le celle fini nelle celle "genitore" a risoluzione più bassa (vista da lontano). */
export function aggregateCells(cells: PheromoneCell[], resolution: number): PheromoneCell[] {
  const out = new Map<string, PheromoneCell>();
  for (const c of cells) {
    let parent: string;
    try {
      parent = getResolution(c.h3) > resolution ? cellToParent(c.h3, resolution) : c.h3;
    } catch {
      continue;
    }
    const prev = out.get(parent);
    if (prev) {
      prev.weight += c.weight;
      prev.reportsCount += c.reportsCount;
      prev.updatedAt = Math.max(prev.updatedAt, c.updatedAt);
    } else {
      out.set(parent, { h3: parent, weight: c.weight, reportsCount: c.reportsCount, updatedAt: c.updatedAt });
    }
  }
  return Array.from(out.values());
}

export interface BBoxLike {
  south: number;
  west: number;
  north: number;
  east: number;
}

export function filterCellsInBBox(cells: PheromoneCell[], bbox: BBoxLike): PheromoneCell[] {
  return cells.filter((c) => {
    try {
      const [lat, lng] = cellToLatLng(c.h3);
      return lat >= bbox.south && lat <= bbox.north && lng >= bbox.west && lng <= bbox.east;
    } catch {
      return false;
    }
  });
}

/**
 * Densità media di feromoni lungo un percorso (0..1).
 * Il percorso calcolato corre sulla mezzeria della strada mentre lə ciclistə può essere passatə
 * sul marciapiede o sulla corsia opposta: per ogni punto prendiamo il massimo tra la cella e le
 * 6 vicine (tolleranza ~20 m).
 */
export function scoreRoutePheromones(
  coordinates: LatLng[],
  cellsMap: Map<string, PheromoneCell>,
  reference: number,
  nowMs = Date.now()
): number {
  if (coordinates.length === 0 || cellsMap.size === 0) return 0;

  const seen = new Set<string>();
  let total = 0;
  let count = 0;

  for (const pt of densify(coordinates, 8)) {
    const h3 = latLngToCell(pt.lat, pt.lng, PHEROMONE_H3_RES);
    if (seen.has(h3)) continue;
    seen.add(h3);
    count++;
    let best = 0;
    for (const n of gridDisk(h3, 1)) {
      const cell = cellsMap.get(n);
      if (cell) best = Math.max(best, decayedWeight(cell, nowMs));
    }
    total += normalizeIntensity(best, reference);
  }

  return count === 0 ? 0 : total / count;
}

/** Ordina le alternative di percorso combinando distanza e saggezza collettiva tramite α ∈ [0, 1]. */
export function rankRoutes(
  routes: PlannedRoute[],
  cells: PheromoneCell[],
  alpha: number
): PlannedRoute[] {
  if (routes.length === 0) return [];
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  const now = Date.now();
  const cellsMap = new Map(cells.map((c) => [c.h3, c]));
  const reference = intensityReference(cells.map((c) => decayedWeight(c, now)));
  const minDist = Math.min(...routes.map((r) => r.distanceM));

  return routes
    .map((route) => {
      const distScore = route.distanceM > 0 ? minDist / route.distanceM : 0;
      const pheroScore = scoreRoutePheromones(route.coordinates, cellsMap, reference, now);
      const combined = (1 - clampedAlpha) * distScore + clampedAlpha * pheroScore;
      return { ...route, pheromoneScore: pheroScore, combinedScore: combined };
    })
    .sort((a, b) => b.combinedScore - a.combinedScore);
}

export interface DisplayCell {
  h3: string;
  lat: number;
  lng: number;
  intensity: number;
}

/**
 * Ammorbidisce la scia SOLO per il disegno (dati e percorsi non cambiano).
 *
 * Una strada dritta attraversa la griglia esagonale passando da una fila di celle all'altra: i
 * centri risultano sfalsati di qualche metro e la scia sembra uno zigzag. In più celle vicine hanno
 * pesi diversi (una presa in un passaggio sì e in uno no) e i colori vengono a macchie. Qui ogni
 * cella prende la media pesata di posizione e intensità con le celle vicine (due anelli) che hanno
 * feromoni. Misurato: lo sfalsamento su una strada dritta scende da 15–19 m a 1–4 m; in una svolta
 * a 90° l'angolo si arrotonda di una decina di metri al vertice, come la traiettoria di una bici.
 */
/** Peso delle celle vicine nella media, per distanza in anelli: le più lontane contano meno (curve più fedeli). */
const RING_WEIGHTS = [1, 1, 0.4];

export function smoothDisplayCells(cells: DisplayCell[], passes = 2, ring = 2): DisplayCell[] {
  let cur = cells;
  for (let p = 0; p < passes; p++) {
    const byH3 = new Map(cur.map((c) => [c.h3, c]));
    cur = cur.map((c) => {
      let lat = 0;
      let lng = 0;
      let intensity = 0;
      let n = 0;
      gridDiskDistances(c.h3, ring).forEach((cellsAtK, k) => {
        const w = RING_WEIGHTS[k] ?? 0.25;
        for (const h of cellsAtK) {
          const o = byH3.get(h);
          if (!o) continue;
          lat += o.lat * w;
          lng += o.lng * w;
          intensity += o.intensity * w;
          n += w;
        }
      });
      return { h3: c.h3, lat: lat / n, lng: lng / n, intensity: intensity / n };
    });
  }
  return cur;
}
