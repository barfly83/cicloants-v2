/**
 * Riquadri fissi per leggere dal database solo la zona visibile (vedi migrazione 0007).
 * Stesse formule della migrazione SQL: CAST(x AS INTEGER) = floor per valori positivi.
 */

/** Celle fini: riquadri da 0,02° (~2 km). */
export const FINE_TILE_PER_DEG = 50;
/** Esagoni della vista da lontano: riquadri da 0,1° (~10 km). */
export const COARSE_TILE_PER_DEG = 10;

const FINE_MUL = 100_000;
const COARSE_MUL = 10_000;

export function fineTile(lat: number, lng: number): number {
  return Math.floor((lat + 90) * FINE_TILE_PER_DEG) * FINE_MUL + Math.floor((lng + 180) * FINE_TILE_PER_DEG);
}

export function coarseTile(lat: number, lng: number): number {
  return Math.floor((lat + 90) * COARSE_TILE_PER_DEG) * COARSE_MUL + Math.floor((lng + 180) * COARSE_TILE_PER_DEG);
}

/** Tutti i riquadri che coprono il bbox (null se sarebbero troppi: zona troppo ampia). */
export function tilesInBBox(
  bbox: { s: number; w: number; n: number; e: number },
  perDeg: number,
  max = 2500
): number[] | null {
  const mul = perDeg === FINE_TILE_PER_DEG ? FINE_MUL : COARSE_MUL;
  const r0 = Math.floor((bbox.s + 90) * perDeg);
  const r1 = Math.floor((bbox.n + 90) * perDeg);
  const c0 = Math.floor((bbox.w + 180) * perDeg);
  const c1 = Math.floor((bbox.e + 180) * perDeg);
  if ((r1 - r0 + 1) * (c1 - c0 + 1) > max) return null;
  const out: number[] = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(r * mul + c);
  return out;
}
