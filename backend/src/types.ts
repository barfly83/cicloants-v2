export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  ALLOWED_ORIGIN?: string;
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
