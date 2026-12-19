export interface LatLng {
  lat: number;
  lng: number;
}

export interface TrackPoint extends LatLng {
  ts: number;
  speedMs?: number | null;
  heading?: number | null;
  accuracyM?: number | null;
}

export type PoiCategory =
  | 'hazard'
  | 'shortcut'
  | 'water'
  | 'ramp'
  | 'parking'
  | 'shop'
  | 'viewpoint'
  | 'other';

export interface PoiDraft {
  id: string;
  lat: number;
  lng: number;
  heading?: number | null;
  category: PoiCategory;
  note: string;
  createdAt: number;
  updatedAt: number;
  status: 'draft' | 'published';
  remoteId?: string;
}

export interface CommunityPoi {
  id: string;
  lat: number;
  lng: number;
  category: PoiCategory;
  description: string;
  upvotes: number;
  createdAt: number;
  authorAlias: string;
}

export interface PheromoneCell {
  h3: string;
  weight: number;
  reportsCount: number;
  updatedAt: number;
}

export interface RouteStep {
  instruction: string;
  streetName: string;
  distanceM: number;
  durationSec: number;
  maneuverType: 'depart' | 'straight' | 'left' | 'right' | 'slight_left' | 'slight_right' | 'uturn' | 'arrive';
  location: LatLng;
}

export interface PlannedRoute {
  id: string;
  label: string;
  source: 'brouter' | 'osrm' | 'demo';
  coordinates: LatLng[];
  distanceM: number;
  durationSec: number;
  elevationGainM: number;
  pheromoneScore: number; // 0..1
  combinedScore: number;  // 0..1
  steps: RouteStep[];
}

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
}

export interface AnonIdentity {
  id: string;
  alias: string;
  publicKeyHash: string;
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
  createdAt: number;
}

export interface AppSettings {
  apiBaseUrl: string;
  alpha: number; // 0 = solo distanza/sicurezza, 1 = massima esperienza collettiva
  endpointTrimMeters: number;
  emergencyPhone: string;
  emergencyLabel: string;
  voiceEnabled: boolean;
  radioVolume: number; // 0..1
}

export const DEFAULT_SETTINGS: AppSettings = {
  apiBaseUrl:
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ||
    'https://cicloants-api.cicloants.workers.dev',
  alpha: 0.7,
  endpointTrimMeters: 300,
  emergencyPhone: '',
  emergencyLabel: 'Contatto di emergenza',
  voiceEnabled: true,
  radioVolume: 0.85,
};

export const POI_META: Record<PoiCategory, { label: string; icon: string; color: string }> = {
  hazard:    { label: 'Pericolo',    icon: '⚠️', color: '#dc2626' },
  shortcut:  { label: 'Scorciatoia', icon: '⚡', color: '#0f766e' },
  water:     { label: 'Acqua',       icon: '💧', color: '#0284c7' },
  ramp:      { label: 'Rampa',       icon: '↗️', color: '#7c3aed' },
  parking:   { label: 'Parcheggio',  icon: '🅿️', color: '#475569' },
  shop:      { label: 'Officina',    icon: '🔧', color: '#d97706' },
  viewpoint: { label: 'Panorama',    icon: '🌄', color: '#059669' },
  other:     { label: 'Nota',        icon: '📍', color: '#334155' },
};
