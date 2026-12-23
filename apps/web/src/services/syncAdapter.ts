import type {
  AnonIdentity,
  CommunityPoi,
  PheromoneCell,
  PoiCategory,
} from '../core/types';
import { aggregateCells, filterCellsInBBox, parseDirections } from '../core/pheromones';
import { PHEROMONE_COARSE_RES, PHEROMONE_H3_RES } from '../core/privacy';
import { localStore } from '../storage/db';
import { signNonce } from './identity';

export interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** Errore del server con il suo codice anti-abuso (implausible, daily_identity, daily_global, banned). */
export class ServerRefusal extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

async function refusal(res: Response, fallback: string): Promise<ServerRefusal> {
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  return new ServerRefusal(data.error || `${fallback} (${res.status})`, res.status, data.code);
}

/** Massimo di celle per singolo invio (il server ne accetta fino a 1000). */
export const PHEROMONE_UPLOAD_CHUNK = 800;

/** Classifica di oggi, del mese o di sempre. */
export type LeaderboardPeriod = 'day' | 'month' | 'all';

export interface LeaderboardRider {
  alias: string;
  km: number;
  rides: number;
  cells: number;
  pioneerCells: number;
  isMe: boolean;
}

/** Riga di una classifica secondaria: `value` è km, km/h o numero di uscite. */
export interface BoardEntry {
  alias: string;
  value: number;
  isMe: boolean;
}

export interface Leaderboard {
  period: string;
  riders: LeaderboardRider[];
  me: { km: number; rides: number; cells: number; pioneerCells: number; rank: number } | null;
  /** Pedalata più lunga, più veloce (media), più uscite (server aggiornati). */
  boards?: { longest: BoardEntry[]; fastest: BoardEntry[]; rides: BoardEntry[] };
  /** Quante formiche: profili, chi ha depositato, attive nel mese e oggi. */
  colony?: { ants: number; depositors: number; activeMonth: number; activeToday: number };
}

/** Dati dell'uscita per le classifiche: codice casuale, tempo in movimento e distanza del telefono. */
export interface RideMeta {
  rideId: string;
  movingSec: number;
  distanceM: number;
}

export interface DepositResult {
  accepted: number;
  /** Celle in cui nessunə era mai passatə prima (solo con backend condiviso). */
  pioneer: number;
}

export type PheromoneResolution = typeof PHEROMONE_H3_RES | typeof PHEROMONE_COARSE_RES;

/** Risoluzioni H3 della vista da lontano ("zone mappate"): lato ~22 km, ~8,5 km, ~3,2 km. */
export const OVERVIEW_RESOLUTIONS = [4, 5, 6] as const;
export type OverviewResolution = (typeof OVERVIEW_RESOLUTIONS)[number];
export type PheromoneOverview = Record<OverviewResolution, PheromoneCell[]>;

async function localOverview(): Promise<PheromoneOverview> {
  const all = await localStore.getPheromoneCells();
  return { 4: aggregateCells(all, 4), 5: aggregateCells(all, 5), 6: aggregateCells(all, 6) };
}

/** Celle dalla cache locale, filtrate per zona e (se serve) aggregate per la vista da lontano. */
async function localCells(bbox: BBox | undefined, res: PheromoneResolution): Promise<PheromoneCell[]> {
  const all = await localStore.getPheromoneCells();
  const inView = bbox ? filterCellsInBBox(all, bbox) : all;
  return res === PHEROMONE_H3_RES ? inView : aggregateCells(inView, res);
}

/**
 * Interfaccia astratta di sincronizzazione:
 * permette di sostituire Cloudflare Workers + D1 con PocketBase o una VPS propria
 * cambiando un solo modulo.
 */
export interface SyncAdapter {
  readonly mode: 'remote' | 'local';
  /** Celle nella zona: res 12 (dettaglio, ~11 m) o res 10 (aggregato, ~76 m). */
  fetchPheromones(bbox?: BBox, res?: PheromoneResolution): Promise<PheromoneCell[]>;
  /** Tutta la mappa in esagoni grandi, per la vista da lontano (quali zone sono mappate). */
  fetchOverview(): Promise<PheromoneOverview>;
  /**
   * Invia AL MASSIMO `PHEROMONE_UPLOAD_CHUNK` celle: per tracce lunghe chiamare a blocchi.
   * `chunkIndex` = 0 per il primo blocco di un'uscita (conta come una uscita in classifica).
   */
  submitPheromoneCells(
    h3Cells: string[],
    quality?: number,
    chunkIndex?: number,
    ride?: RideMeta,
    dirs?: number[]
  ): Promise<DepositResult>;
  /** Verso di percorrenza per un'uscita già inviata senza (non cambia il peso). */
  submitDirections(h3Cells: string[], dirs: number[], quality?: number): Promise<number>;
  fetchLeaderboard(period: LeaderboardPeriod): Promise<Leaderboard>;
  setAlias(alias: string): Promise<string>;
  fetchPois(bbox?: BBox): Promise<CommunityPoi[]>;
  publishPoi(input: {
    lat: number;
    lng: number;
    category: PoiCategory;
    description: string;
  }): Promise<CommunityPoi>;
  upvotePoi(poiId: string): Promise<{ upvotes: number; voted: boolean }>;
}

/** Adapter locale: funziona offline o quando nessun backend è ancora configurato. */
export class LocalOnlySyncAdapter implements SyncAdapter {
  readonly mode = 'local' as const;

  async fetchPheromones(bbox?: BBox, res: PheromoneResolution = PHEROMONE_H3_RES): Promise<PheromoneCell[]> {
    return localCells(bbox, res);
  }

  async fetchOverview(): Promise<PheromoneOverview> {
    return localOverview();
  }

  async submitPheromoneCells(h3Cells: string[], quality = 1): Promise<DepositResult> {
    await localStore.depositLocalCells(h3Cells, quality);
    return { accepted: h3Cells.length, pioneer: 0 };
  }

  async submitDirections(): Promise<number> {
    return 0;
  }

  async fetchLeaderboard(period: LeaderboardPeriod): Promise<Leaderboard> {
    return { period, riders: [], me: null };
  }

  async setAlias(alias: string): Promise<string> {
    return alias;
  }

  async fetchPois(): Promise<CommunityPoi[]> {
    return [];
  }

  async publishPoi(input: {
    lat: number;
    lng: number;
    category: PoiCategory;
    description: string;
  }): Promise<CommunityPoi> {
    const id = await localStore.getIdentity();
    return {
      id: `local-${crypto.randomUUID()}`,
      lat: input.lat,
      lng: input.lng,
      category: input.category,
      description: input.description,
      upvotes: 0,
      createdAt: Date.now(),
      authorAlias: id?.alias || 'locale',
    };
  }

  async upvotePoi(): Promise<{ upvotes: number; voted: boolean }> {
    return { upvotes: 1, voted: true };
  }
}

/** Adapter Cloudflare Workers + D1 con autenticazione anonima firmata ECDSA P-256. */
export class CloudflareSyncAdapter implements SyncAdapter {
  readonly mode = 'remote' as const;
  private token: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly getIdentity: () => Promise<AnonIdentity>
  ) {}

  private endpoint(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private async ensureToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.token;
    }

    const identity = await this.getIdentity();

    const chalRes = await fetch(this.endpoint('/api/auth/challenge'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKeyJwk: identity.publicKeyJwk,
        alias: identity.alias,
      }),
    });
    if (!chalRes.ok) {
      throw await refusal(chalRes, 'Challenge fallita');
    }
    const { nonce } = (await chalRes.json()) as { nonce: string };

    const signature = await signNonce(identity, nonce);
    const verRes = await fetch(this.endpoint('/api/auth/verify'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKeyHash: identity.publicKeyHash,
        nonce,
        signature,
      }),
    });
    if (!verRes.ok) {
      throw await refusal(verRes, 'Verifica identità fallita');
    }
    const { token, expiresAt } = (await verRes.json()) as { token: string; expiresAt: number };
    this.token = token;
    this.tokenExpiresAt = expiresAt;
    return token;
  }

  async fetchPheromones(bbox?: BBox, res: PheromoneResolution = PHEROMONE_H3_RES): Promise<PheromoneCell[]> {
    const params = new URLSearchParams({ res: String(res) });
    if (bbox) {
      params.set('s', bbox.south.toFixed(5));
      params.set('w', bbox.west.toFixed(5));
      params.set('n', bbox.north.toFixed(5));
      params.set('e', bbox.east.toFixed(5));
    }
    try {
      const res2 = await fetch(this.endpoint(`/api/pheromones?${params.toString()}`));
      if (!res2.ok) throw new Error(`Lettura feromoni fallita (${res2.status})`);
      const raw = (await res2.json()) as { cells: Array<PheromoneCell & { dir?: string }> };
      // Verso di percorrenza: "settore:percento,…" → quote per settore
      const data = {
        cells: raw.cells.map(({ dir, ...c }) => {
          const dirs = parseDirections(dir);
          return dirs ? { ...c, dirs } : c;
        }),
      };
      // In cache solo il dettaglio: l'aggregato si ricalcola dalle celle fini
      if (res === PHEROMONE_H3_RES) await localStore.upsertPheromoneCells(data.cells);
      return data.cells;
    } catch (err) {
      // Offline: si mostra quello che c'è in cache (propri depositi + zone già viste)
      console.warn('Feromoni remoti non disponibili, uso la cache locale:', err);
      return localCells(bbox, res);
    }
  }

  async fetchOverview(): Promise<PheromoneOverview> {
    try {
      const r = await fetch(this.endpoint('/api/pheromones/overview'));
      if (!r.ok) throw new Error(`Vista da lontano non caricata (${r.status})`);
      const raw = (await r.json()) as { updatedAt: number; cells: Record<string, Array<[string, number]>> };
      const toCells = (list: Array<[string, number]> = []): PheromoneCell[] =>
        list.map(([h3, weight]) => ({ h3, weight, reportsCount: 0, updatedAt: raw.updatedAt }));
      return { 4: toCells(raw.cells['4']), 5: toCells(raw.cells['5']), 6: toCells(raw.cells['6']) };
    } catch (err) {
      console.warn('Vista da lontano dal server non disponibile, uso la cache locale:', err);
      return localOverview();
    }
  }

  async submitPheromoneCells(
    h3Cells: string[],
    quality = 1,
    chunkIndex = 0,
    ride?: RideMeta,
    dirs?: number[]
  ): Promise<DepositResult> {
    if (h3Cells.length > PHEROMONE_UPLOAD_CHUNK) {
      throw new Error(`Troppe celle in un solo invio (${h3Cells.length} > ${PHEROMONE_UPLOAD_CHUNK})`);
    }
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint('/api/pheromones'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        cells: h3Cells,
        ...(dirs && dirs.length === h3Cells.length ? { dirs } : {}),
        quality,
        chunkIndex,
        ...(ride ?? {}),
      }),
    });
    if (!res.ok) throw await refusal(res, 'Invio feromoni fallito');
    const data = (await res.json()) as DepositResult;
    await localStore.depositLocalCells(h3Cells, quality);
    return { accepted: data.accepted ?? 0, pioneer: data.pioneer ?? 0 };
  }

  async submitDirections(h3Cells: string[], dirs: number[], quality = 1): Promise<number> {
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint('/api/pheromones/directions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ cells: h3Cells, dirs, quality }),
    });
    if (!res.ok) throw await refusal(res, 'Invio del verso fallito');
    const data = (await res.json()) as { updated?: number };
    return data.updated ?? 0;
  }

  async fetchLeaderboard(period: LeaderboardPeriod): Promise<Leaderboard> {
    let headers: HeadersInit = {};
    try {
      headers = { Authorization: `Bearer ${await this.ensureToken()}` };
    } catch {
      // Classifica leggibile anche senza autenticazione (senza la propria posizione)
    }
    const res = await fetch(this.endpoint(`/api/leaderboard?period=${period}`), { headers });
    if (!res.ok) throw new Error(`Classifica non disponibile (${res.status})`);
    return (await res.json()) as Leaderboard;
  }

  async setAlias(alias: string): Promise<string> {
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint('/api/profile/alias'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ alias }),
    });
    const data = (await res.json().catch(() => ({}))) as { alias?: string; error?: string };
    if (!res.ok || !data.alias) throw new Error(data.error || `Cambio pseudonimo fallito (${res.status})`);
    this.token = null; // il token contiene il vecchio pseudonimo
    return data.alias;
  }

  async fetchPois(bbox?: BBox): Promise<CommunityPoi[]> {
    const qs = bbox
      ? `?s=${bbox.south.toFixed(4)}&w=${bbox.west.toFixed(4)}&n=${bbox.north.toFixed(4)}&e=${bbox.east.toFixed(4)}`
      : '';
    const res = await fetch(this.endpoint(`/api/pois${qs}`));
    if (!res.ok) throw new Error(`Lettura POI fallita (${res.status})`);
    const data = (await res.json()) as { pois: CommunityPoi[] };
    return data.pois;
  }

  async publishPoi(input: {
    lat: number;
    lng: number;
    category: PoiCategory;
    description: string;
  }): Promise<CommunityPoi> {
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint('/api/pois'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`Pubblicazione POI fallita (${res.status})`);
    const data = (await res.json()) as { poi: CommunityPoi };
    return data.poi;
  }

  async upvotePoi(poiId: string): Promise<{ upvotes: number; voted: boolean }> {
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint(`/api/pois/${encodeURIComponent(poiId)}/upvote`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Upvote fallito (${res.status})`);
    return (await res.json()) as { upvotes: number; voted: boolean };
  }
}

export function createSyncAdapter(
  apiBaseUrl: string,
  getIdentity: () => Promise<AnonIdentity>
): SyncAdapter {
  const trimmed = apiBaseUrl.trim();
  if (!trimmed) return new LocalOnlySyncAdapter();
  return new CloudflareSyncAdapter(trimmed, getIdentity);
}
