export interface LatLng {
  lat: number;
  lng: number;
}

export interface TrackPoint extends LatLng {
  ts: number;
  speedMs?: number | null;
  heading?: number | null;
  accuracyM?: number | null;
  /** true se il punto apre un nuovo tratto (dopo una pausa o una ripresa dopo crash). */
  segmentStart?: boolean;
}

/** Valutazione del percorso data dallə ciclistə a fine uscita (moltiplica il feromone depositato). */
export type RideQuality = 0.5 | 1 | 1.5;

export type RideStatus =
  | 'review'    // appena conclusa: lə ciclistə deve decidere cosa farne
  | 'pending'   // da depositare: in coda di invio (rete assente o errore)
  | 'deposited' // feromoni depositati
  | 'private'   // tenuta solo sul telefono, nessun feromone
  | 'too_short';// dopo il taglio privacy non resta nulla da depositare

/** Uscita registrata: resta SOLO sul dispositivo (IndexedDB). */
export interface RideRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  points: TrackPoint[];
  distanceM: number;
  movingTimeSec: number;
  status: RideStatus;
  quality: RideQuality;
  source: 'gps' | 'gpx';
  /** Celle ancora da inviare (coda resiliente: si svuota a blocchi). */
  pendingCells?: string[];
  /** Verso di percorrenza delle celle ancora da inviare (maschere di bit, parallele a pendingCells). */
  pendingDirs?: number[];
  /** Il server conosce il verso di questa uscita (inviato con le celle o recuperato dopo). */
  directionsSent?: boolean;
  depositedCells?: number;
  /** Celle in cui questa uscita è stata la prima in assoluto (dato dal server). */
  pioneerCells?: number;
  label?: string;
}

/** Registrazione in corso, salvata di continuo per sopravvivere a crash e chiusure del browser. */
export interface ActiveRide {
  startedAt: number;
  points: TrackPoint[];
  paused: boolean;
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
  /**
   * Verso di percorrenza: per ciascuno degli 8 settori da 45° (0 = verso nord, 2 = est…) la quota
   * del peso depositata andando in quel verso. Assente = verso sconosciuto (passaggi vecchi):
   * la cella vale in entrambi i versi.
   */
  dirs?: number[];
  /** Solo nella memoria del telefono: ultima volta che la cella è stata scaricata o depositata. */
  seenAt?: number;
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
  source: 'brouter' | 'osrm' | 'colony';
  /** Solo per la scia della colonia: metri percorsi sulle tracce stesse (non su strada). */
  trailM?: number;
  /** Solo per la scia della colonia: i tratti sulle tracce (per l'avviso contromano). */
  trailParts?: LatLng[][];
  /** Metri della scia contro il senso unico di OpenStreetMap (undefined = non ancora verificato). */
  contraflowM?: number;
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
  /** Mappa scura: automatica (alba/tramonto del luogo), sempre chiara o sempre scura. */
  mapTheme: 'auto' | 'day' | 'night';
  /** Scelta dal pulsante sulla mappa in modalità automatica: vale fino al prossimo alba/tramonto. */
  themeOverride?: { theme: 'day' | 'night'; until: number };
  /** Versione delle regole del tema già applicate (migrazioni una tantum). */
  themeVersion?: number;
  /** Migrazione una tantum: guida vocale spenta di default (build successive alla 30). */
  voiceVersion?: number;
  /** Schermo in Pedala (app Android): 'auto' = acceso solo navigando un percorso; 'always' = sempre. */
  screenOn?: 'auto' | 'always';
  /** Schermate di benvenuto già viste. */
  onboardingDone: boolean;
  /** Spiegazioni mostrate una volta, la prima volta che si apre una sezione ('profile', 'map', 'sos'). */
  tipsSeen?: string[];
}

export const DEFAULT_SETTINGS: AppSettings = {
  apiBaseUrl:
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ||
    'https://cicloants-api.cicloants.workers.dev',
  alpha: 0.7,
  endpointTrimMeters: 300,
  emergencyPhone: '',
  emergencyLabel: 'Contatto di emergenza',
  voiceEnabled: false,
  radioVolume: 0.85,
  mapTheme: 'auto',
  onboardingDone: false,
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
