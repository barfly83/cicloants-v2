import type { ColonyLeg } from '../core/corridor';
import { angleDeltaDeg, bearingDeg, haversineM } from '../core/geo';
import type { GeocodeResult, LatLng, PlannedRoute, RouteStep } from '../core/types';

const BROUTER_BASE = 'https://brouter.de/brouter';
const PHOTON_BASE = 'https://photon.komoot.io/api/';

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';

/** Tempi massimi: con rete debole o un servizio che non risponde, meglio un messaggio che un'attesa infinita. */
const SEARCH_TIMEOUT_MS = 8000;
const ROUTE_TIMEOUT_MS = 20000; // BRouter su un viaggio lungo può metterci parecchi secondi

/** Il servizio esterno non ha risposto in tempo. */
export class ServiceTimeoutError extends Error {}

/**
 * BRouter (server pubblico gratuito) ha interrotto il calcolo: lo fa con i tratti lunghi
 * (oltre 80–100 km in linea d'aria) o quando è molto carico ("thread-priority-watchdog").
 */
export class RouteRejectedError extends Error {}

/** Sopra questa distanza in linea d'aria (somma dei tratti) un rifiuto di BRouter è dovuto alla lunghezza. */
const LONG_TRIP_M = 60_000;

async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted) throw new ServiceTimeoutError('timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ricerca indirizzi: Photon (OSM, nessuna chiave) con riserva Nominatim.
 * Photon accetta solo lang = default|de|en|fr: "default" restituisce i nomi locali (italiani in Italia).
 */
export async function searchPlace(query: string, bias?: LatLng): Promise<GeocodeResult[]> {
  const q = query.trim();
  if (q.length < 3) return [];

  try {
    const results = await searchPhoton(q, bias);
    if (results.length > 0) return results;
  } catch {
    // Photon non raggiungibile: si prova Nominatim
  }
  return searchNominatim(q, bias);
}

async function searchPhoton(q: string, bias?: LatLng): Promise<GeocodeResult[]> {
  const params = new URLSearchParams({ q, limit: '8', lang: 'default' });
  if (bias) {
    params.set('lat', bias.lat.toFixed(4));
    params.set('lon', bias.lng.toFixed(4));
  }

  const res = await fetchWithTimeout(`${PHOTON_BASE}?${params.toString()}`, SEARCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Photon ${res.status}`);

  const json = (await res.json()) as {
    features?: Array<{
      geometry: { coordinates: [number, number] };
      properties: {
        name?: string;
        street?: string;
        housenumber?: string;
        district?: string;
        city?: string;
        country?: string;
      };
    }>;
  };

  return dedupeResults(
    (json.features || []).map((f) => {
      const p = f.properties;
      const main = p.name || [p.street, p.housenumber].filter(Boolean).join(' ');
      const parts = [main, p.district && p.district !== p.city ? p.district : '', p.city].filter(Boolean);
      return {
        label: parts.join(', ') || 'Luogo',
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
      };
    })
  );
}

async function searchNominatim(q: string, bias?: LatLng): Promise<GeocodeResult[]> {
  const params = new URLSearchParams({ q, format: 'jsonv2', limit: '6', 'accept-language': 'it' });
  if (bias) {
    // Preferenza (non vincolo) per la zona attorno allə ciclistə
    const d = 0.3;
    params.set('viewbox', `${bias.lng - d},${bias.lat + d},${bias.lng + d},${bias.lat - d}`);
  }
  const res = await fetchWithTimeout(`${NOMINATIM_BASE}?${params.toString()}`, SEARCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Ricerca indirizzi non disponibile (${res.status})`);
  const rows = (await res.json()) as Array<{ display_name: string; lat: string; lon: string }>;
  return dedupeResults(
    rows.map((r) => ({
      label: r.display_name.split(', ').slice(0, 3).join(', '),
      lat: Number(r.lat),
      lng: Number(r.lon),
    }))
  );
}

/** Photon restituisce un risultato per ogni tronco della stessa via: ne teniamo uno per etichetta. */
function dedupeResults(results: GeocodeResult[]): GeocodeResult[] {
  const seen = new Set<string>();
  return results
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng))
    .filter((r) => {
      const key = r.label.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 5);
}

/** Estrae istruzioni di svolta semplificate direttamente dalla geometria stradale. */
function deriveStepsFromGeometry(coords: LatLng[], totalDurationSec: number): RouteStep[] {
  if (coords.length < 2) return [];

  const steps: RouteStep[] = [
    {
      instruction: 'Parti lungo il percorso indicato',
      streetName: '',
      distanceM: 0,
      durationSec: 0,
      maneuverType: 'depart',
      location: coords[0],
    },
  ];

  let totalDist = 0;
  for (let i = 1; i < coords.length; i++) totalDist += haversineM(coords[i - 1], coords[i]);
  const avgSpeed = totalDurationSec > 0 ? totalDist / totalDurationSec : 4.2; // ~15 km/h

  let segAccum = 0;
  let lastTurnIdx = 0;

  for (let i = 2; i < coords.length - 1; i++) {
    segAccum += haversineM(coords[i - 1], coords[i]);
    if (i - lastTurnIdx < 2 || segAccum < 45) continue;

    const b1 = bearingDeg(coords[i - 2], coords[i - 1]);
    const b2 = bearingDeg(coords[i - 1], coords[i + 1]);
    const delta = angleDeltaDeg(b1, b2);

    if (Math.abs(delta) >= 38) {
      let maneuverType: RouteStep['maneuverType'] = 'straight';
      let instruction = 'Prosegui dritto';
      if (delta >= 120 || delta <= -120) {
        maneuverType = 'uturn';
        instruction = 'Inverti il senso di marcia';
      } else if (delta > 65) {
        maneuverType = 'right';
        instruction = 'Svolta a destra';
      } else if (delta > 38) {
        maneuverType = 'slight_right';
        instruction = 'Tieni la destra';
      } else if (delta < -65) {
        maneuverType = 'left';
        instruction = 'Svolta a sinistra';
      } else {
        maneuverType = 'slight_left';
        instruction = 'Tieni la sinistra';
      }

      steps.push({
        instruction,
        streetName: '',
        distanceM: segAccum,
        durationSec: segAccum / Math.max(2, avgSpeed),
        maneuverType,
        location: coords[i - 1],
      });
      segAccum = 0;
      lastTurnIdx = i;
    }
  }

  steps.push({
    instruction: 'Destinazione raggiunta',
    streetName: '',
    distanceM: segAccum,
    durationSec: segAccum / Math.max(2, avgSpeed),
    maneuverType: 'arrive',
    location: coords[coords.length - 1],
  });

  return steps;
}

async function fetchBrouterProfile(
  points: LatLng[],
  profile: 'trekking' | 'safety' | 'fastbike',
  label: string
): Promise<PlannedRoute | null> {
  // BRouter accetta più punti: A|tappa1|…|B
  const lonlats = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join('|');
  const url = `${BROUTER_BASE}?lonlats=${encodeURIComponent(lonlats)}&profile=${profile}&alternativeidx=0&format=geojson`;

  const res = await fetchWithTimeout(url, ROUTE_TIMEOUT_MS);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (/watchdog|killed/i.test(text)) throw new RouteRejectedError(text.slice(0, 120));
    return null;
  }

  const geojson = (await res.json()) as {
    features?: Array<{
      geometry: { coordinates: Array<[number, number, number?]> };
      properties?: {
        'track-length'?: string;
        'total-time'?: string;
        'filtered ascend'?: string;
      };
    }>;
  };

  const feat = geojson.features?.[0];
  const raw = feat?.geometry?.coordinates;
  if (!raw || raw.length < 2) return null;

  const coordinates: LatLng[] = raw.map((c) => ({ lat: c[1], lng: c[0] }));
  const distM = Number(feat?.properties?.['track-length']) || computeLength(coordinates);
  const durSec = Number(feat?.properties?.['total-time']) || distM / 4.2;
  const elevM = Number(feat?.properties?.['filtered ascend']) || 0;

  return {
    id: `brouter-${profile}`,
    label,
    source: 'brouter',
    coordinates,
    distanceM: distM,
    durationSec: durSec,
    elevationGainM: Math.max(0, Math.round(elevM)),
    pheromoneScore: 0,
    combinedScore: 0,
    steps: deriveStepsFromGeometry(coordinates, durSec),
  };
}

function computeLength(coords: LatLng[]): number {
  let d = 0;
  for (let i = 1; i < coords.length; i++) d += haversineM(coords[i - 1], coords[i]);
  return d;
}

/**
 * Calcola alternative ciclabili via BRouter (non ancora ordinate).
 * L'ordinamento per distanza + feromoni (α) lo fa `rankRoutes` con le celle della zona del percorso.
 */
export async function planBikeRoutes(points: LatLng[]): Promise<PlannedRoute[]> {
  const jobs = await Promise.allSettled([
    fetchBrouterProfile(points, 'safety', 'Sicuro: ciclabili e vie tranquille'),
    fetchBrouterProfile(points, 'trekking', 'Equilibrato'),
    fetchBrouterProfile(points, 'fastbike', 'Veloce: strade principali'),
  ]);

  const unique = new Map<string, PlannedRoute>();
  for (const job of jobs) {
    if (job.status === 'fulfilled' && job.value) {
      const r = job.value;
      const sig = `${Math.round(r.distanceM / 50)}-${r.coordinates.length}`;
      if (!unique.has(sig)) unique.set(sig, r);
    }
  }

  const routes = Array.from(unique.values());
  if (routes.length === 0) {
    const failed = (cls: new (message?: string) => Error) => jobs.some((j) => j.status === 'rejected' && j.reason instanceof cls);
    let tripM = 0;
    for (let i = 1; i < points.length; i++) tripM += haversineM(points[i - 1], points[i]);
    if (failed(RouteRejectedError)) {
      throw new Error(
        tripM > LONG_TRIP_M
          ? 'Il servizio gratuito che calcola i percorsi non accetta tratti così lunghi (oltre 80 km circa in linea d’aria): aggiungi una tappa a metà strada.'
          : 'Il servizio gratuito che calcola i percorsi è molto carico in questo momento: riprova tra poco.'
      );
    }
    throw new Error(
      failed(ServiceTimeoutError)
        ? 'Il servizio dei percorsi (BRouter) non risponde: riprova tra poco.'
        : 'Impossibile calcolare percorsi in questo momento (controlla la connessione)'
    );
  }

  return routes;
}

/**
 * Percorso "Scia della colonia" (vedi core/corridor.ts): tratti sulla scia così come sono
 * stati pedalati, raccordati su strada da BRouter (profilo trekking).
 */
export async function planColonyRoute(legs: ColonyLeg[]): Promise<PlannedRoute | null> {
  if (legs.length === 0) return null;
  const parts = await Promise.all(
    legs.map(async (leg) => {
      if (leg.kind === 'trail') {
        const d = computeLength(leg.points);
        return { coords: leg.points, distM: d, durSec: d / 4.2, elevM: 0 };
      }
      const direct = haversineM(leg.from, leg.to);
      if (direct < 40) {
        return { coords: [leg.from, leg.to], distM: direct, durSec: direct / 4.2, elevM: 0 };
      }
      const r = await fetchBrouterProfile([leg.from, leg.to], 'trekking', '').catch(() => null);
      if (!r) return null;
      return { coords: r.coordinates, distM: r.distanceM, durSec: r.durationSec, elevM: r.elevationGainM };
    })
  );
  if (parts.some((p) => p === null)) return null;
  const coordinates: LatLng[] = [];
  let distM = 0;
  let durSec = 0;
  let elevM = 0;
  for (const p of parts as Array<{ coords: LatLng[]; distM: number; durSec: number; elevM: number }>) {
    coordinates.push(...(coordinates.length ? p.coords.slice(1) : p.coords));
    distM += p.distM;
    durSec += p.durSec;
    elevM += p.elevM;
  }
  const trailM = legs.reduce((n, l) => n + (l.kind === 'trail' ? computeLength(l.points) : 0), 0);
  return {
    id: 'colony',
    label: 'Scia della colonia 🐜',
    source: 'colony',
    coordinates,
    distanceM: distM,
    durationSec: durSec,
    elevationGainM: Math.round(elevM),
    pheromoneScore: 0,
    combinedScore: 0,
    trailM: Math.round(trailM),
    steps: deriveStepsFromGeometry(coordinates, durSec),
  };
}
