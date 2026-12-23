/**
 * Sensi unici di OpenStreetMap lungo la scia della colonia, da Overpass (solo le strade entro 12 m
 * dalle tracce: si inviano le tracce della colonia, non la posizione né la partenza/destinazione).
 * Sono escluse le strade dove le bici possono andare nei due sensi (oneway:bicycle=no, corsie
 * ciclabili in controsenso).
 */
import type { OnewayWay } from '../core/contraflow';
import type { LatLng } from '../core/types';

/** Server principale e un ripiego (più lento): [indirizzo, attesa massima in ms]. */
const ENDPOINTS: Array<[string, number]> = [
  ['https://overpass-api.de/api/interpreter', 12_000],
  ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 30_000],
];

/** Un punto ogni ~25 m basta per il filtro "vicino alla linea". */
function thin(pts: LatLng[], every = 3): LatLng[] {
  return pts.filter((_, i) => i % every === 0 || i === pts.length - 1);
}

export async function fetchOnewaysAlong(trails: LatLng[][]): Promise<OnewayWay[]> {
  const lines = trails
    .filter((t) => t.length >= 2)
    .map((t) => thin(t).map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(','));
  if (lines.length === 0) return [];
  const around = lines.map((l) => `way(around:12,${l})[highway];`).join('');
  const query = `[out:json][timeout:20];(${around})->.w;
(way.w[oneway~"^(yes|1|-1|true)$"]; way.w[junction=roundabout];)->.o;
(.o; - way.o["oneway:bicycle"="no"];)->.o2;
(.o2; - way.o2[cycleway~"opposite"];)->.r;
.r out tags geom;`;
  for (const [url, timeoutMs] of ENDPOINTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = (await res.json()) as {
        elements: Array<{ type: string; tags?: Record<string, string>; geometry?: Array<{ lat: number; lon: number }> }>;
      };
      return data.elements
        .filter((e) => e.type === 'way' && e.geometry && e.geometry.length >= 2)
        .map((e) => {
          const pts = e.geometry!.map((g) => ({ lat: g.lat, lng: g.lon }));
          // oneway=-1: il verso consentito è opposto al disegno della via
          return { pts: e.tags?.oneway === '-1' ? pts.reverse() : pts };
        });
    } catch {
      // si prova il prossimo server
    }
  }
  throw new Error('Sensi unici non disponibili');
}
