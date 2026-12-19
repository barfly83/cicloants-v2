import type {
  AnonIdentity,
  CommunityPoi,
  PheromoneCell,
  PoiCategory,
} from '../core/types';
import { localStore } from '../storage/db';
import { signNonce } from './identity';

export interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * Interfaccia astratta di sincronizzazione:
 * permette di sostituire Cloudflare Workers + D1 con PocketBase o una VPS propria
 * cambiando un solo modulo.
 */
export interface SyncAdapter {
  readonly mode: 'remote' | 'local';
  fetchPheromones(bbox?: BBox): Promise<PheromoneCell[]>;
  submitPheromoneCells(h3Cells: string[], quality?: number): Promise<{ accepted: number }>;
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

  async fetchPheromones(): Promise<PheromoneCell[]> {
    return localStore.getPheromoneCells();
  }

  async submitPheromoneCells(h3Cells: string[], quality = 1): Promise<{ accepted: number }> {
    await localStore.depositLocalCells(h3Cells, quality);
    return { accepted: h3Cells.length };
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
      throw new Error(`Challenge fallita (${chalRes.status})`);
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
      throw new Error(`Verifica identità fallita (${verRes.status})`);
    }
    const { token, expiresAt } = (await verRes.json()) as { token: string; expiresAt: number };
    this.token = token;
    this.tokenExpiresAt = expiresAt;
    return token;
  }

  async fetchPheromones(bbox?: BBox): Promise<PheromoneCell[]> {
    const qs = bbox
      ? `?s=${bbox.south.toFixed(4)}&w=${bbox.west.toFixed(4)}&n=${bbox.north.toFixed(4)}&e=${bbox.east.toFixed(4)}`
      : '';
    const res = await fetch(this.endpoint(`/api/pheromones${qs}`));
    if (!res.ok) throw new Error(`Lettura feromoni fallita (${res.status})`);
    const data = (await res.json()) as { cells: PheromoneCell[] };
    await localStore.upsertPheromoneCells(data.cells);
    return data.cells;
  }

  async submitPheromoneCells(h3Cells: string[], quality = 1): Promise<{ accepted: number }> {
    const token = await this.ensureToken();
    const res = await fetch(this.endpoint('/api/pheromones'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ cells: h3Cells, quality }),
    });
    if (!res.ok) throw new Error(`Invio feromoni fallito (${res.status})`);
    const data = (await res.json()) as { accepted: number };
    await localStore.depositLocalCells(h3Cells, quality);
    return data;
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
