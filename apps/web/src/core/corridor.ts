/**
 * "Scia della colonia": trova tra A e B il corridoio che segue le strade più battute
 * e lo percorre sulle tracce stesse della colonia.
 *
 * Perché serve: i calcolatori (BRouter) non conoscono i feromoni. Senza questo, α può solo
 * scegliere tra le loro proposte, e se nessuna passa dalla scia la scia non viene mai proposta.
 *
 * Come funziona:
 * 1. ricerca A* sulla griglia H3 a risoluzione 10 (~70 m) dentro un'ellisse attorno ad A–B,
 *    dove attraversare una cella costa meno quanto più è battuta: dà il corridoio;
 * 2. i tratti di scia lunghi del corridoio si percorrono cella per cella sulla griglia fine
 *    (~10 m): è il tracciato reale delle formiche, contromano e marciapiedi compresi, che un
 *    navigatore stradale non seguirebbe mai (farebbe il giro dell'isolato);
 * 3. solo i raccordi (partenza → scia, scia → scia, scia → arrivo) si chiedono a BRouter.
 */
import { cellToLatLng, cellToParent, gridDisk, latLngToCell } from 'h3-js';
import { haversineM } from './geo';
import { decayedWeight, intensityReference, normalizeIntensity } from './pheromones';
import { PHEROMONE_COARSE_RES, PHEROMONE_H3_RES } from './privacy';
import type { LatLng, PheromoneCell } from './types';

/** Quanto la scia "accorcia" la strada: una cella battutissima costa il 20% di una vuota. */
const MAX_DISCOUNT = 0.8;
/** Intensità minima (0..1) per considerare una cella parte della scia. */
const TRAIL_MIN = 0.3;
/** Un tratto di scia conta solo se è lungo almeno così. */
const MIN_RUN_M = 250;
/** Oltre questa distanza A–B la ricerca diventa troppo pesante per il telefono. */
const MAX_DIRECT_M = 30_000;

interface CoarseInfo {
  norm: number;
  best: LatLng;
}

class MinHeap {
  private items: Array<[number, string]> = [];
  get size(): number {
    return this.items.length;
  }
  push(prio: number, key: string): void {
    const a = this.items;
    a.push([prio, key]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): [number, string] {
    const a = this.items;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

function center(h3: string): LatLng {
  const [lat, lng] = cellToLatLng(h3);
  return { lat, lng };
}

/** Intensità della scia per cella da ~70 m, con il centro della sua cella fine più battuta. */
function coarseTrail(cells: PheromoneCell[], now: number): Map<string, CoarseInfo> {
  const weights = cells.map((c) => decayedWeight(c, now));
  const reference = intensityReference(weights);
  const bestFine = new Map<string, { w: number; h3: string }>();
  cells.forEach((c, i) => {
    let parent: string;
    try {
      parent = cellToParent(c.h3, PHEROMONE_COARSE_RES);
    } catch {
      return;
    }
    const cur = bestFine.get(parent);
    if (!cur || weights[i] > cur.w) bestFine.set(parent, { w: weights[i], h3: c.h3 });
  });
  const out = new Map<string, CoarseInfo>();
  for (const [parent, { w, h3 }] of bestFine) {
    out.set(parent, { norm: normalizeIntensity(w, reference), best: center(h3) });
  }
  return out;
}

/** Cammino A* tra le celle da ~70 m di A e B, scontato dove c'è scia. */
function searchCorridor(from: LatLng, to: LatLng, trail: Map<string, CoarseInfo>): string[] | null {
  const start = latLngToCell(from.lat, from.lng, PHEROMONE_COARSE_RES);
  const goal = latLngToCell(to.lat, to.lng, PHEROMONE_COARSE_RES);
  const direct = haversineM(from, to);
  // Ellisse: si accettano deviazioni fino al +50% (più 800 m per i tragitti brevi)
  const maxDetour = direct * 1.5 + 800;
  const minCost = 1 - MAX_DISCOUNT;

  const g = new Map<string, number>([[start, 0]]);
  const prev = new Map<string, string>();
  const centers = new Map<string, LatLng>();
  const getCenter = (h: string) => {
    let c = centers.get(h);
    if (!c) {
      c = center(h);
      centers.set(h, c);
    }
    return c;
  };
  const heap = new MinHeap();
  heap.push(haversineM(getCenter(start), to) * minCost, start);
  const closed = new Set<string>();
  let expanded = 0;

  while (heap.size > 0) {
    const [, cur] = heap.pop();
    if (closed.has(cur)) continue;
    if (cur === goal) break;
    closed.add(cur);
    if (++expanded > 120_000) return null;
    const cc = getCenter(cur);
    for (const nb of gridDisk(cur, 1)) {
      if (nb === cur || closed.has(nb)) continue;
      const nc = getCenter(nb);
      if (haversineM(from, nc) + haversineM(nc, to) > maxDetour) continue;
      const norm = trail.get(nb)?.norm ?? 0;
      const step = haversineM(cc, nc) * (1 - MAX_DISCOUNT * norm);
      const cand = g.get(cur)! + step;
      if (cand < (g.get(nb) ?? Infinity)) {
        g.set(nb, cand);
        prev.set(nb, cur);
        heap.push(cand + haversineM(nc, to) * minCost, nb);
      }
    }
  }
  if (!prev.has(goal) && start !== goal) return null;
  const path = [goal];
  while (path[path.length - 1] !== start) path.push(prev.get(path[path.length - 1])!);
  return path.reverse();
}

/** Un pezzo del percorso della colonia: su strada (lo calcola BRouter) o sulla scia stessa. */
export type ColonyLeg = { kind: 'road'; from: LatLng; to: LatLng } | { kind: 'trail'; points: LatLng[] };

/**
 * Cammino sulla scia fine (celle da ~10 m) tra due celle: si muove solo su celle con feromoni,
 * scavalcando al massimo un buco di una cella. È il tracciato reale delle formiche, quindi
 * include contromano, marciapiedi e scorciatoie che un navigatore stradale non farebbe.
 */
function followTrail(startH3: string, goalH3: string, fine: Map<string, number>): LatLng[] | null {
  if (!fine.has(startH3) || !fine.has(goalH3)) return null;
  const goalC = center(goalH3);
  const g = new Map<string, number>([[startH3, 0]]);
  const prev = new Map<string, string>();
  const heap = new MinHeap();
  heap.push(0, startH3);
  const closed = new Set<string>();
  while (heap.size > 0) {
    const [, cur] = heap.pop();
    if (cur === goalH3) break;
    if (closed.has(cur)) continue;
    closed.add(cur);
    if (closed.size > 50_000) return null;
    const cc = center(cur);
    for (const nb of gridDisk(cur, 2)) {
      if (nb === cur || closed.has(nb)) continue;
      const norm = fine.get(nb);
      if (norm === undefined) continue;
      const nc = center(nb);
      const cand = g.get(cur)! + haversineM(cc, nc) * (1 - MAX_DISCOUNT * norm);
      if (cand < (g.get(nb) ?? Infinity)) {
        g.set(nb, cand);
        prev.set(nb, cur);
        heap.push(cand + haversineM(nc, goalC) * (1 - MAX_DISCOUNT), nb);
      }
    }
  }
  if (!prev.has(goalH3)) return null;
  const path = [goalH3];
  while (path[path.length - 1] !== startH3) path.push(prev.get(path[path.length - 1])!);
  path.reverse();
  // Centri delle celle, ammorbiditi (media su 5 punti) per togliere la "scalettatura" esagonale
  const pts = path.map(center);
  return pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return p;
    const win = pts.slice(Math.max(0, i - 2), Math.min(pts.length, i + 3));
    return {
      lat: win.reduce((n, q) => n + q.lat, 0) / win.length,
      lng: win.reduce((n, q) => n + q.lng, 0) / win.length,
    };
  });
}

const MAX_TRAIL_RUNS = 5;
/** Un raccordo sulla scia fine tra due tratti è accettato se non allunga più di così. */
const BRIDGE_MAX_RATIO = 2.2;

function pathLength(pts: LatLng[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversineM(pts[i - 1], pts[i]);
  return d;
}

/**
 * Piano del percorso "Scia della colonia" tra `from` e `to`: tratti sulla scia (tracciato reale)
 * raccordati da tratti su strada. Vuoto se non c'è una scia utile.
 */
export function colonyPlan(from: LatLng, to: LatLng, cells: PheromoneCell[], now = Date.now()): ColonyLeg[] {
  if (cells.length === 0) return [];
  if (haversineM(from, to) > MAX_DIRECT_M) return [];
  const trail = coarseTrail(cells, now);
  const path = searchCorridor(from, to, trail);
  if (!path) return [];

  const weights = cells.map((c) => decayedWeight(c, now));
  const reference = intensityReference(weights);
  const fine = new Map<string, number>();
  cells.forEach((c, i) => fine.set(c.h3, normalizeIntensity(weights[i], reference)));

  // Tratti consecutivi di scia lungo il corridoio
  const runs: CoarseInfo[][] = [];
  let run: CoarseInfo[] = [];
  for (const h of path) {
    const info = trail.get(h);
    if (info && info.norm >= TRAIL_MIN) {
      run.push(info);
    } else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);

  // Ogni tratto di scia lungo il corridoio, seguito sulla scia fine
  const segments: LatLng[][] = [];
  for (const r of runs) {
    const pts = followTrail(
      latLngToCell(r[0].best.lat, r[0].best.lng, PHEROMONE_H3_RES),
      latLngToCell(r[r.length - 1].best.lat, r[r.length - 1].best.lng, PHEROMONE_H3_RES),
      fine
    );
    if (pts && pts.length >= 2) segments.push(pts);
  }

  // Due tratti consecutivi si uniscono se la scia fine li collega davvero (es. la scia gira attorno
  // a una piazza mentre il corridoio a esagoni grandi la taglia in diagonale): si va su strada solo
  // dove la scia manca.
  const merged: LatLng[][] = [];
  for (const seg of segments) {
    const last = merged[merged.length - 1];
    if (last) {
      const a = last[last.length - 1];
      const b = seg[0];
      const bridge = followTrail(
        latLngToCell(a.lat, a.lng, PHEROMONE_H3_RES),
        latLngToCell(b.lat, b.lng, PHEROMONE_H3_RES),
        fine
      );
      const direct = haversineM(a, b);
      if (bridge && pathLength(bridge) <= Math.max(direct * BRIDGE_MAX_RATIO, direct + 300)) {
        merged[merged.length - 1] = [...last, ...bridge.slice(1), ...seg.slice(1)];
        continue;
      }
    }
    merged.push(seg);
  }

  let kept = merged.filter((m) => pathLength(m) >= MIN_RUN_M);
  if (kept.length > MAX_TRAIL_RUNS) {
    const longest = new Set(
      kept
        .map((m, i) => ({ i, len: pathLength(m) }))
        .sort((x, y) => y.len - x.len)
        .slice(0, MAX_TRAIL_RUNS)
        .map((x) => x.i)
    );
    kept = kept.filter((_, i) => longest.has(i));
  }

  const legs: ColonyLeg[] = [];
  let cursor = from;
  for (const pts of kept) {
    if (haversineM(cursor, pts[0]) > 15) legs.push({ kind: 'road', from: cursor, to: pts[0] });
    legs.push({ kind: 'trail', points: pts });
    cursor = pts[pts.length - 1];
  }
  if (!legs.some((l) => l.kind === 'trail')) return [];
  if (haversineM(cursor, to) > 15) legs.push({ kind: 'road', from: cursor, to });
  return legs;
}
