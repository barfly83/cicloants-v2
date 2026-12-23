import { cellToLatLng, cellToParent, getResolution, gridDisk, gridDiskDistances, latLngToCell } from 'h3-js';
import { bearingDeg } from './geo';
import { DIRECTION_BINS, PHEROMONE_H3_RES } from './privacy';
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

/**
 * Passaggi stimati in una cella, per i colori della mappa. Una cella grande somma le celle da 10 m
 * che contiene, e un solo passaggio ne attraversa circa √7 per ogni livello H3 di differenza
 * (7 dentro un esagono di res 10): senza questa divisione una strada pedalata una volta sola
 * sembrerebbe pedalata sette volte.
 */
export function passesEstimate(weight: number, res: number): number {
  return weight / Math.pow(Math.sqrt(7), Math.max(0, PHEROMONE_H3_RES - res));
}

/**
 * Intensità per i colori della mappa (0..1), sui passaggi stimati: un passaggio solo vale 0 (azzurro),
 * il riferimento (95° percentile del quadro, minimo 8 passaggi) vale 1 (rosso). Scala logaritmica.
 * Diversa da normalizeIntensity, che serve al calcolo del percorso e lì un passaggio solo deve contare.
 */
export function displayIntensity(passes: number, reference: number): number {
  if (passes <= 1) return 0;
  return Math.min(1, Math.log(passes) / Math.log(Math.max(2, reference)));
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

  const pts = densify(coordinates, 8);
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    const h3 = latLngToCell(pt.lat, pt.lng, PHEROMONE_H3_RES);
    if (seen.has(h3)) continue;
    seen.add(h3);
    count++;
    // Verso del percorso in questo punto: conta solo il feromone depositato andando così
    const heading = bearingDeg(pts[Math.max(0, i - 2)], pts[Math.min(pts.length - 1, i + 2)]);
    let best = 0;
    for (const n of gridDisk(h3, 1)) {
      const cell = cellsMap.get(n);
      if (cell) best = Math.max(best, decayedWeight(cell, nowMs) * directionFactor(cell.dirs, heading));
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

/**
 * Verso di percorrenza (vedi `PheromoneCell.dirs`).
 *
 * Una strada pedalata sempre in un verso (es. un contromano usato solo al ritorno) non deve
 * diventare "scia" nel verso opposto. Il server manda per ogni cella le quote per settore come
 * testo compatto "settore:percento,…" (es. "2:90,6:10").
 */
export function parseDirections(dir: unknown): number[] | undefined {
  if (typeof dir !== 'string' || dir === '') return undefined;
  const out = new Array<number>(DIRECTION_BINS).fill(0);
  let any = false;
  for (const part of dir.split(',')) {
    const [k, v] = part.split(':').map(Number);
    if (Number.isInteger(k) && k >= 0 && k < DIRECTION_BINS && v > 0) {
      out[k] = Math.min(1, v / 100);
      any = true;
    }
  }
  return any ? out : undefined;
}

/** Quota del peso che non ha un verso noto (passaggi registrati prima del verso). */
function unknownShare(dirs: number[]): number {
  return Math.max(0, 1 - dirs.reduce((n, x) => n + x, 0));
}

function angleDiff(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/**
 * Quanto vale la cella per chi la attraversa andando verso `headingDeg` (0..1): 1 se tutti i
 * passaggi noti vanno in quel verso (o il verso è sconosciuto), 0 se vanno tutti nel verso
 * opposto. I settori vicini contano in proporzione (45° di scarto = metà), così curve e incroci
 * non sono puniti.
 */
export function directionFactor(dirs: number[] | undefined, headingDeg: number): number {
  if (!dirs) return 1;
  let f = unknownShare(dirs);
  for (let k = 0; k < DIRECTION_BINS; k++) {
    if (dirs[k] > 0) f += dirs[k] * Math.max(0, 1 - angleDiff(headingDeg, k * 45) / 90);
  }
  return Math.min(1, f);
}

/**
 * Verso prevalente di una cella (gradi, 0 = nord) se è percorsa quasi solo in un verso
 * (almeno il 75% del peso entro 45°), altrimenti null: doppio senso o verso sconosciuto.
 */
export function dominantBearing(dirs: number[] | undefined): number | null {
  if (!dirs) return null;
  let best = 0;
  for (let k = 1; k < DIRECTION_BINS; k++) if (dirs[k] > dirs[best]) best = k;
  const prev = (best + DIRECTION_BINS - 1) % DIRECTION_BINS;
  const next = (best + 1) % DIRECTION_BINS;
  const share = dirs[best] + dirs[prev] + dirs[next];
  if (share < 0.75) return null;
  // Media tra i settori vicini, pesata
  let x = 0;
  let y = 0;
  for (const k of [prev, best, next]) {
    const r = (k * 45 * Math.PI) / 180;
    x += Math.sin(r) * dirs[k];
    y += Math.cos(r) * dirs[k];
  }
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

/** Somma i versi di più celle, pesati per il loro peso (per le celle grandi del corridoio). */
export function mergeDirections(parts: Array<{ weight: number; dirs?: number[] }>): number[] | undefined {
  let total = 0;
  const acc = new Array<number>(DIRECTION_BINS).fill(0);
  let any = false;
  for (const p of parts) {
    if (!(p.weight > 0)) continue;
    total += p.weight;
    if (!p.dirs) continue;
    any = true;
    for (let k = 0; k < DIRECTION_BINS; k++) acc[k] += p.dirs[k] * p.weight;
  }
  if (!any || total <= 0) return undefined;
  return acc.map((v) => v / total);
}
