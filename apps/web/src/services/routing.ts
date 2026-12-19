import { angleDeltaDeg, bearingDeg, haversineM } from '../core/geo';
import { rankRoutes } from '../core/pheromones';
import type {
  GeocodeResult,
  LatLng,
  PheromoneCell,
  PlannedRoute,
  RouteStep,
} from '../core/types';

const BROUTER_BASE = 'https://brouter.de/brouter';
const PHOTON_BASE = 'https://photon.komoot.io/api/';

/** Ricerca indirizzi tramite Photon (OpenStreetMap, nessuna chiave API). */
export async function searchPlace(query: string, bias?: LatLng): Promise<GeocodeResult[]> {
  const q = query.trim();
  if (q.length < 3) return [];

  const params = new URLSearchParams({ q, limit: '5', lang: 'it' });
  if (bias) {
    params.set('lat', bias.lat.toFixed(4));
    params.set('lon', bias.lng.toFixed(4));
  }

  const res = await fetch(`${PHOTON_BASE}?${params.toString()}`);
  if (!res.ok) throw new Error(`Geocoding non disponibile (${res.status})`);

  const json = (await res.json()) as {
    features?: Array<{
      geometry: { coordinates: [number, number] };
      properties: { name?: string; street?: string; housenumber?: string; city?: string; country?: string };
    }>;
  };

  return (json.features || []).map((f) => {
    const p = f.properties;
    const parts = [
      p.name || [p.street, p.housenumber].filter(Boolean).join(' '),
      p.city,
      p.country,
    ].filter(Boolean);
    return {
      label: parts.join(', ') || 'Luogo',
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
    };
  });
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
    instruction: 'Sei arrivato a destinazione',
    streetName: '',
    distanceM: segAccum,
    durationSec: segAccum / Math.max(2, avgSpeed),
    maneuverType: 'arrive',
    location: coords[coords.length - 1],
  });

  return steps;
}

async function fetchBrouterProfile(
  from: LatLng,
  to: LatLng,
  profile: 'trekking' | 'safety' | 'fastbike',
  label: string
): Promise<PlannedRoute | null> {
  const lonlats = `${from.lng.toFixed(6)},${from.lat.toFixed(6)}|${to.lng.toFixed(6)},${to.lat.toFixed(6)}`;
  const url = `${BROUTER_BASE}?lonlats=${encodeURIComponent(lonlats)}&profile=${profile}&alternativeidx=0&format=geojson`;

  const res = await fetch(url);
  if (!res.ok) return null;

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

/** Calcola alternative ciclabili via BRouter e le ordina in base a distanza + feromoni collettivi. */
export async function planBikeRoutes(
  from: LatLng,
  to: LatLng,
  pheromoneCells: PheromoneCell[],
  alpha: number
): Promise<PlannedRoute[]> {
  const jobs = await Promise.allSettled([
    fetchBrouterProfile(from, to, 'safety', 'Sicuro (ciclabili e vie tranquille)'),
    fetchBrouterProfile(from, to, 'trekking', 'Equilibrato (trekking)'),
    fetchBrouterProfile(from, to, 'fastbike', 'Veloce (strada)'),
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
    throw new Error('Impossibile calcolare percorsi in questo momento (controlla la connessione)');
  }

  return rankRoutes(routes, pheromoneCells, alpha);
}

/** Percorso dimostrativo a Roma (per testare la vista 3D course-up direttamente dalla scrivania). */
export function buildDemoRoute(): PlannedRoute {
  const coords: LatLng[] = [
    { lat: 41.8902, lng: 12.4922 }, // Colosseo
    { lat: 41.8909, lng: 12.4890 },
    { lat: 41.8919, lng: 12.4865 },
    { lat: 41.8935, lng: 12.4848 }, // Fori Imperiali
    { lat: 41.8954, lng: 12.4828 }, // Piazza Venezia
    { lat: 41.8956, lng: 12.4792 },
    { lat: 41.8952, lng: 12.4756 }, // Largo Argentina
    { lat: 41.8954, lng: 12.4722 }, // Campo de' Fiori
    { lat: 41.8936, lng: 12.4706 },
    { lat: 41.8912, lng: 12.4694 }, // Ponte Sisto
    { lat: 41.8895, lng: 12.4689 },
    { lat: 41.8888, lng: 12.4670 }, // Trastevere
  ];
  const distM = computeLength(coords);
  const durSec = distM / 4.2;
  return {
    id: 'demo-rome',
    label: 'Giro demo: Colosseo → Trastevere',
    source: 'demo',
    coordinates: coords,
    distanceM: distM,
    durationSec: durSec,
    elevationGainM: 18,
    pheromoneScore: 0.72,
    combinedScore: 0.85,
    steps: deriveStepsFromGeometry(coords, durSec),
  };
}
