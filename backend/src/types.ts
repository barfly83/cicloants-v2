export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  ALLOWED_ORIGIN?: string;
  /** Evaporazione feromoni per ora ("0" = spenta, fase di costruzione mappa). */
  EVAPORATION_PER_HOUR?: string;
  /** Token per gli endpoint di moderazione /api/admin/* (secret; se assente sono disattivati). */
  ADMIN_TOKEN?: string;
  /** Token GitHub (solo issue del repository CONTACT_REPO) per il modulo di contatto del sito (secret). */
  GITHUB_CONTACT_TOKEN?: string;
  /** Repository privato dove arrivano i messaggi del modulo di contatto, "proprietario/nome". */
  CONTACT_REPO?: string;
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

export const VALID_CATEGORIES = new Set<PoiCategory>([
  'hazard',
  'shortcut',
  'water',
  'ramp',
  'parking',
  'shop',
  'viewpoint',
  'other',
]);
