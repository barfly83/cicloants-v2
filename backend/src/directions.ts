/**
 * Verso di percorrenza dei feromoni: 8 settori da 45° (0 = nord, 2 = est, 4 = sud, 6 = ovest).
 * Nel database ogni cella ha d0..d7 = peso depositato andando in quel settore; il resto di
 * `weight` (passaggi registrati prima) vale in entrambi i versi.
 */
export const DIRECTION_BINS = 8;

const COLS = Array.from({ length: DIRECTION_BINS }, (_, k) => `d${k}`);
export const DIR_COLUMNS = COLS.join(', ');

/**
 * Maschere dei versi (bit k = settore k) per cella, dall'invio del telefono: `dirs` è parallelo a
 * `cells`. Valori non validi = verso sconosciuto (0). Celle ripetute: i versi si uniscono.
 */
export function readMasks(cells: unknown[], dirs: unknown): Map<string, number> {
  const out = new Map<string, number>();
  const list = Array.isArray(dirs) && dirs.length === cells.length ? dirs : null;
  cells.forEach((c, i) => {
    if (typeof c !== 'string') return;
    const m = list ? Number(list[i]) : 0;
    const mask = Number.isInteger(m) && m > 0 && m < 1 << DIRECTION_BINS ? m : 0;
    out.set(c, (out.get(c) ?? 0) | mask);
  });
  return out;
}

/** Quote per settore in testo compatto ("2:90,6:10", percento del peso), vuoto se nessun verso noto. */
export function directionText(weight: number, d: number[]): string {
  if (!(weight > 0)) return '';
  const parts: string[] = [];
  d.forEach((v, k) => {
    const pct = Math.round((Math.min(v, weight) / weight) * 100);
    if (pct > 0) parts.push(`${k}:${pct}`);
  });
  return parts.join(',');
}

/** Toglie d0..d7 dalla riga e mette al loro posto `dir` (solo se c'è un verso noto). */
export function withDirection<T extends Record<string, unknown>>(row: T): Omit<T, 'raw'> & { dir?: string } {
  const r = { ...row } as Record<string, unknown>;
  const d = COLS.map((c) => Number(r[c]) || 0);
  for (const c of COLS) delete r[c];
  const raw = Number(r.raw) || 0;
  delete r.raw;
  const text = directionText(raw, d);
  if (text) r.dir = text;
  return r as Omit<T, 'raw'> & { dir?: string };
}

/** SQL: per ogni settore, `espressione(k)` — es. `d0 = …, d1 = …`. */
export function eachDir(expr: (col: string, k: number) => string, sep = ', '): string {
  return COLS.map((c, k) => expr(c, k)).join(sep);
}
