import type {
  AnonIdentity,
  AppSettings,
  PheromoneCell,
  PoiDraft,
} from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';

const DB_NAME = 'cicloants-v2';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv');
      }
      if (!db.objectStoreNames.contains('poiDrafts')) {
        db.createObjectStore('poiDrafts', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pheromones')) {
        db.createObjectStore('pheromones', { keyPath: 'h3' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const localStore = {
  async getIdentity(): Promise<AnonIdentity | null> {
    return kvGet<AnonIdentity>('identity');
  },
  async saveIdentity(identity: AnonIdentity): Promise<void> {
    await kvSet('identity', identity);
  },

  async getSettings(): Promise<AppSettings> {
    const saved = await kvGet<Partial<AppSettings>>('settings');
    return { ...DEFAULT_SETTINGS, ...(saved || {}) };
  },
  async saveSettings(settings: AppSettings): Promise<void> {
    await kvSet('settings', settings);
  },

  async getAllPoiDrafts(): Promise<PoiDraft[]> {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('poiDrafts', 'readonly');
      const req = tx.objectStore('poiDrafts').getAll();
      req.onsuccess = () => {
        const items = (req.result as PoiDraft[]) || [];
        items.sort((a, b) => b.createdAt - a.createdAt);
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  },
  async savePoiDraft(draft: PoiDraft): Promise<void> {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('poiDrafts', 'readwrite');
      tx.objectStore('poiDrafts').put(draft);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async deletePoiDraft(id: string): Promise<void> {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('poiDrafts', 'readwrite');
      tx.objectStore('poiDrafts').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async getPheromoneCells(): Promise<PheromoneCell[]> {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pheromones', 'readonly');
      const req = tx.objectStore('pheromones').getAll();
      req.onsuccess = () => resolve((req.result as PheromoneCell[]) || []);
      req.onerror = () => reject(req.error);
    });
  },
  async upsertPheromoneCells(cells: PheromoneCell[]): Promise<void> {
    if (cells.length === 0) return;
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pheromones', 'readwrite');
      const store = tx.objectStore('pheromones');
      for (const c of cells) store.put(c);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async depositLocalCells(h3List: string[], quality = 1): Promise<void> {
    const existing = await localStore.getPheromoneCells();
    const map = new Map(existing.map((c) => [c.h3, c]));
    const now = Date.now();
    for (const h3 of h3List) {
      const prev = map.get(h3);
      if (prev) {
        prev.weight += quality;
        prev.reportsCount += 1;
        prev.updatedAt = now;
      } else {
        map.set(h3, { h3, weight: quality, reportsCount: 1, updatedAt: now });
      }
    }
    await localStore.upsertPheromoneCells(Array.from(map.values()));
  },
  async clearPheromoneCells(): Promise<void> {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pheromones', 'readwrite');
      tx.objectStore('pheromones').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
};
