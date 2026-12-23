import type {
  ActiveRide,
  AnonIdentity,
  AppSettings,
  PheromoneCell,
  PoiDraft,
  RideRecord,
} from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';

const DB_NAME = 'cicloants-v2';
/**
 * v2: archivio `rides` (uscite registrate, solo locali) e cache feromoni azzerata,
 * perché le celle sono passate dalla risoluzione H3 10 alla 12.
 */
const DB_VERSION = 2;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const oldVersion = ev.oldVersion;
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv');
      }
      if (!db.objectStoreNames.contains('poiDrafts')) {
        db.createObjectStore('poiDrafts', { keyPath: 'id' });
      }
      if (oldVersion < 2 && db.objectStoreNames.contains('pheromones')) {
        db.deleteObjectStore('pheromones');
      }
      if (!db.objectStoreNames.contains('pheromones')) {
        db.createObjectStore('pheromones', { keyPath: 'h3' });
      }
      if (!db.objectStoreNames.contains('rides')) {
        db.createObjectStore('rides', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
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

async function kvDelete(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getAll<T>(store: string): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve((req.result as T[]) || []);
    req.onerror = () => reject(req.error);
  });
}

async function put<T>(store: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function del(store: string, key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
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

  // ── Registrazione in corso (sopravvive a crash, ricarica, chiusura del browser) ──
  async getActiveRide(): Promise<ActiveRide | null> {
    return kvGet<ActiveRide>('activeRide');
  },
  async saveActiveRide(ride: ActiveRide): Promise<void> {
    await kvSet('activeRide', ride);
  },
  async clearActiveRide(): Promise<void> {
    await kvDelete('activeRide');
  },

  // ── Uscite registrate (solo locali) ──
  async getAllRides(): Promise<RideRecord[]> {
    const rides = await getAll<RideRecord>('rides');
    return rides.sort((a, b) => b.startedAt - a.startedAt);
  },
  async saveRide(ride: RideRecord): Promise<void> {
    await put('rides', ride);
  },
  async deleteRide(id: string): Promise<void> {
    await del('rides', id);
  },

  // ── Bozze POI ──
  async getAllPoiDrafts(): Promise<PoiDraft[]> {
    const items = await getAll<PoiDraft>('poiDrafts');
    return items.sort((a, b) => b.createdAt - a.createdAt);
  },
  async savePoiDraft(draft: PoiDraft): Promise<void> {
    await put('poiDrafts', draft);
  },
  async deletePoiDraft(id: string): Promise<void> {
    await del('poiDrafts', id);
  },

  // ── Cache celle feromone (res 12): propri depositi + celle scaricate ──
  async getPheromoneCells(): Promise<PheromoneCell[]> {
    return getAll<PheromoneCell>('pheromones');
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
    if (h3List.length === 0) return;
    const db = await openDb();
    const now = Date.now();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pheromones', 'readwrite');
      const store = tx.objectStore('pheromones');
      for (const h3 of h3List) {
        const req = store.get(h3);
        req.onsuccess = () => {
          const prev = req.result as PheromoneCell | undefined;
          store.put(
            prev
              ? { ...prev, weight: prev.weight + quality, reportsCount: prev.reportsCount + 1, updatedAt: now }
              : { h3, weight: quality, reportsCount: 1, updatedAt: now }
          );
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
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
