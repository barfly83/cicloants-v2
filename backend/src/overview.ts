import { cellToParent, getResolution, isValidCell } from 'h3-js';

/**
 * Vista da lontano ("zone mappate"): somma i feromoni aggregati (res 10) in esagoni grandi, per far
 * vedere a colpo d'occhio quali città e zone sono già mappate. Sono zone di chilometri: nessuna traccia.
 */
export const OVERVIEW_RESOLUTIONS = [4, 5, 6] as const;
/**
 * Il riassunto lo ricalcola l'operazione oraria (scheduled), e solo se ci sono stati depositi nuovi.
 * Se per qualche motivo è più vecchio di così, lo ricalcola la prima richiesta.
 */
export const OVERVIEW_MAX_AGE_MS = 3 * 3_600_000;

export type Overview = Record<string, Array<[string, number]>>;

export function buildOverview(rows: Array<{ h3: string; weight: number }>): Overview {
  const out: Overview = {};
  for (const res of OVERVIEW_RESOLUTIONS) {
    const sums = new Map<string, number>();
    for (const r of rows) {
      if (!(r.weight > 0) || !isValidCell(r.h3) || getResolution(r.h3) < res) continue;
      const parent = cellToParent(r.h3, res);
      sums.set(parent, (sums.get(parent) ?? 0) + r.weight);
    }
    out[res] = [...sums].map(([h, w]) => [h, Math.round(w * 10) / 10]);
  }
  return out;
}

/** Ricalcola il riassunto da pheromone_coarse e lo salva in overview_cache. Restituisce il JSON. */
export async function refreshOverview(db: D1Database, now = Date.now()): Promise<string> {
  const rows = await db.prepare('SELECT h3, weight FROM pheromone_coarse').all<{ h3: string; weight: number }>();
  const data = JSON.stringify({ updatedAt: now, cells: buildOverview(rows.results ?? []) });
  await db
    .prepare(
      `INSERT INTO overview_cache (id, data, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    )
    .bind(data, now)
    .run();
  return data;
}
