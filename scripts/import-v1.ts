/**
 * Importa i feromoni della CicloAnts v1 (Supabase, tabella `pheromones`: lat, lng, intensity, ts)
 * nel formato attuale (celle H3 res 12 in D1). Uso una tantum:
 *
 *   node_modules/.bin/esbuild scripts/import-v1.ts --bundle --platform=node --format=esm --outfile=/tmp/import-v1.mjs
 *   node /tmp/import-v1.mjs <pheromones.json> <output.sql>
 *   npx --workspace=backend wrangler d1 execute cicloants-db --remote --file <output.sql>
 *
 * La v1 salvava solo punti "nuovi" (fusi entro 33 m) senza l'ordine del percorso. Ogni invio (stesso
 * timestamp) corrisponde a un'uscita: la si ricostruisce collegando i punti vicini, poi si applicano
 * le STESSE regole di privacy di oggi (taglio di 300 m a inizio e fine) prima di generare le celle.
 * Il file sorgente NON va nel repository: la v1 non tagliava gli estremi delle tracce.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { cellToLatLng, cellToParent } from 'h3-js';
import { haversineM } from '../apps/web/src/core/geo';
import { PHEROMONE_COARSE_RES, trackToAnonymizedCells } from '../apps/web/src/core/privacy';
import type { LatLng } from '../apps/web/src/core/types';

interface V1Point { lat: number; lng: number; intensity: number; ts: string }

/** Oltre questa distanza due punti dello stesso invio non vengono collegati (buco, non strada). */
const MAX_LINK_M = 90;
const TRIM_M = 300;

const [src, out] = process.argv.slice(2);
const points = JSON.parse(readFileSync(src, 'utf8')) as V1Point[];

const batches = new Map<string, V1Point[]>();
for (const p of points) {
  const key = p.ts.slice(0, 19);
  batches.set(key, [...(batches.get(key) || []), p]);
}

/** Catena "vicino più vicino" partendo da un estremo: ricostruisce l'ordine lungo il percorso. */
function chain(pts: V1Point[]): LatLng[][] {
  const rest = pts.map((p) => ({ lat: p.lat, lng: p.lng }));
  // estremo: il punto più lontano dal baricentro
  const c = { lat: rest.reduce((s, p) => s + p.lat, 0) / rest.length, lng: rest.reduce((s, p) => s + p.lng, 0) / rest.length };
  rest.sort((a, b) => haversineM(b, c) - haversineM(a, c));
  const ordered: LatLng[] = [rest.shift()!];
  while (rest.length) {
    const last = ordered[ordered.length - 1];
    let bi = 0;
    for (let i = 1; i < rest.length; i++) if (haversineM(last, rest[i]) < haversineM(last, rest[bi])) bi = i;
    ordered.push(rest.splice(bi, 1)[0]);
  }
  const segs: LatLng[][] = [[ordered[0]]];
  for (let i = 1; i < ordered.length; i++) {
    if (haversineM(ordered[i - 1], ordered[i]) > MAX_LINK_M) segs.push([]);
    segs[segs.length - 1].push(ordered[i]);
  }
  return segs.filter((s) => s.length >= 2);
}

const weights = new Map<string, number>();
const reports = new Map<string, number>();
let rides = 0;
for (const [key, pts] of batches) {
  const segs = chain(pts);
  // Peso: la v1 depositava ~120/√n per passaggio; si stima il numero di passaggi (1..10) per punto
  const dose = 120 / Math.sqrt(Math.max(pts.length, 30));
  const passes = Math.max(1, Math.min(10, Math.round(pts.reduce((s, p) => s + p.intensity, 0) / pts.length / dose)));
  const cells = trackToAnonymizedCells(segs, TRIM_M);
  console.log(`${key}: ${pts.length} punti → ${segs.length} tratti → ${cells.length} celle (peso ${passes})`);
  if (cells.length) rides++;
  for (const h of cells) {
    weights.set(h, (weights.get(h) || 0) + passes);
    reports.set(h, (reports.get(h) || 0) + 1);
  }
}

const now = Date.now();
const rows = [...weights.entries()].map(([h, w]) => {
  const [lat, lng] = cellToLatLng(h);
  const tile = Math.floor((lat + 90) * 50) * 100000 + Math.floor((lng + 180) * 50);
  return `('${h}', ${w}, ${reports.get(h)}, ${now}, ${lat.toFixed(7)}, ${lng.toFixed(7)}, 12, '${cellToParent(h, PHEROMONE_COARSE_RES)}', ${tile})`;
});
const sql: string[] = ['-- Import feromoni CicloAnts prima versione → formato attuale (celle H3 res 12, estremi tagliati 300 m)'];
for (let i = 0; i < rows.length; i += 200) {
  sql.push(
    `INSERT INTO pheromone_cells (h3, weight, reports_count, updated_at, lat, lng, res, parent_h3, tile) VALUES\n${rows.slice(i, i + 200).join(',\n')}\n` +
      `ON CONFLICT(h3) DO UPDATE SET weight = weight + excluded.weight, reports_count = reports_count + excluded.reports_count, updated_at = excluded.updated_at;`
  );
}
// Esagoni della vista da lontano (migrazione 0007): ricalcolati dalle celle fini
sql.push(
  `INSERT OR REPLACE INTO pheromone_coarse (h3, weight, reports_count, updated_at, lat, lng, tile)
SELECT parent_h3, sum(weight), sum(reports_count), max(updated_at), avg(lat), avg(lng),
       CAST((avg(lat) + 90) * 10 AS INTEGER) * 10000 + CAST((avg(lng) + 180) * 10 AS INTEGER)
FROM pheromone_cells WHERE res = 12 GROUP BY parent_h3;`
);
writeFileSync(out, sql.join('\n\n') + '\n');
console.log(`\n${rides} uscite, ${weights.size} celle → ${out}`);
