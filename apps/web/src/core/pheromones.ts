import { latLngToCell } from 'h3-js';
import { PHEROMONE_H3_RES } from './privacy';
import type { LatLng, PheromoneCell, PlannedRoute } from './types';

/** Tasso di evaporazione orario (dimezza l'intensità in ~30 giorni se ρ = 0.001/h). */
export const DEFAULT_EVAPORATION_PER_HOUR = 0.001;

/** Calcola il peso effettivo di una cella tenendo conto del decadimento temporale. */
export function decayedWeight(cell: PheromoneCell, nowMs = Date.now()): number {
  const ageHours = Math.max(0, (nowMs - cell.updatedAt) / 3_600_000);
  return cell.weight * Math.pow(1 - DEFAULT_EVAPORATION_PER_HOUR, ageHours);
}

/** Calcola la densità media di feromoni lungo un percorso (0..1). */
export function scoreRoutePheromones(
  coordinates: LatLng[],
  cellsMap: Map<string, PheromoneCell>,
  nowMs = Date.now()
): number {
  if (coordinates.length === 0 || cellsMap.size === 0) return 0;

  const seen = new Set<string>();
  let total = 0;
  let count = 0;

  for (const pt of coordinates) {
    const h3 = latLngToCell(pt.lat, pt.lng, PHEROMONE_H3_RES);
    if (seen.has(h3)) continue;
    seen.add(h3);
    count++;
    const cell = cellsMap.get(h3);
    if (cell) {
      total += decayedWeight(cell, nowMs);
    }
  }

  if (count === 0) return 0;
  const avg = total / count;
  // Normalizzazione morbida (satura intorno a ~8 contributi medi per cella)
  return 1 - Math.exp(-avg / 4);
}

/** Ordina le alternative di percorso combinando distanza e saggezza collettiva tramite α ∈ [0, 1]. */
export function rankRoutes(
  routes: PlannedRoute[],
  cells: PheromoneCell[],
  alpha: number
): PlannedRoute[] {
  if (routes.length === 0) return [];
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  const cellsMap = new Map(cells.map((c) => [c.h3, c]));
  const minDist = Math.min(...routes.map((r) => r.distanceM));
  const now = Date.now();

  return routes
    .map((route) => {
      const distScore = route.distanceM > 0 ? minDist / route.distanceM : 0;
      const pheroScore = scoreRoutePheromones(route.coordinates, cellsMap, now);
      const combined = (1 - clampedAlpha) * distScore + clampedAlpha * pheroScore;
      return {
        ...route,
        pheromoneScore: pheroScore,
        combinedScore: combined,
      };
    })
    .sort((a, b) => b.combinedScore - a.combinedScore);
}
