/**
 * Anti-abuso senza dati personali: niente IP, niente email.
 *
 * - Plausibilità: una traccia vera è fatta di celle contigue; uno "spruzzo" di celle sparse no.
 * - Tetti giornalieri: per profilo (più basso nelle prime 24 ore) e per tutta la colonia
 *   (protegge anche i limiti del piano gratuito del database).
 * - Registro dei depositi per 30 giorni, per poter annullare i feromoni di un profilo bloccato.
 */

/** Celle al giorno per profilo: ~6.000 celle ≈ 100 km. */
export const DAILY_CELLS_PER_IDENTITY = 6000;
/** Nelle prime 24 ore di un profilo nuovo: ~2.000 celle ≈ 32 km. */
export const DAILY_CELLS_NEW_IDENTITY = 2000;
/**
 * Celle al giorno per tutta la colonia. Ogni cella scritta costa ~4 righe nel database
 * (tabella + indici) e il piano gratuito ne concede 100.000 al giorno.
 */
export const DAILY_CELLS_GLOBAL = 15000;
/** Profili nuovi al giorno dalla stessa rete (wifi di casa, ufficio, operatore mobile). */
export const DAILY_NEW_IDENTITIES_PER_NET = 10;
/** Celle al giorno dalla stessa rete (più profili insieme). */
export const DAILY_CELLS_PER_NET = 12000;
/** Giorni di conservazione del registro dei depositi. */
export const DEPOSIT_LOG_DAYS = 30;

/** Due celle "si toccano" se i centri distano meno di così (le celle res 12 distano ~19 m). */
const LINK_M = 30;

export interface LatLngPoint {
  lat: number;
  lng: number;
}

/**
 * Numero di gruppi di celle contigue. Celle vicine (entro LINK_M) stanno nello stesso gruppo.
 * Griglia a secchi + union-find: lineare, leggero anche con 1000 celle.
 */
export function countComponents(points: LatLngPoint[], linkM = LINK_M): number {
  const n = points.length;
  if (n === 0) return 0;
  const lat0 = points[0].lat;
  const mPerDegLat = 111_320;
  const mPerDegLng = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const xy = points.map((p) => [p.lng * mPerDegLng, p.lat * mPerDegLat] as const);

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const buckets = new Map<string, number[]>();
  const key = (bx: number, by: number) => `${bx}:${by}`;
  xy.forEach(([x, y], i) => {
    const k = key(Math.floor(x / linkM), Math.floor(y / linkM));
    const arr = buckets.get(k);
    if (arr) arr.push(i);
    else buckets.set(k, [i]);
  });
  const link2 = linkM * linkM;
  xy.forEach(([x, y], i) => {
    const bx = Math.floor(x / linkM);
    const by = Math.floor(y / linkM);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const j of buckets.get(key(bx + dx, by + dy)) ?? []) {
          if (j <= i) continue;
          const ddx = xy[j][0] - x;
          const ddy = xy[j][1] - y;
          if (ddx * ddx + ddy * ddy <= link2) union(i, j);
        }
      }
    }
  });

  let groups = 0;
  for (let i = 0; i < n; i++) if (find(i) === i) groups++;
  return groups;
}

/**
 * Un invio è plausibile se le celle formano pochi tratti continui.
 * Tolleranza ampia: pause, buchi del GPS e la suddivisione in blocchi (ordinati per indice H3,
 * non per percorso) spezzano una traccia vera in qualche decina di pezzi, non in centinaia.
 */
export function isPlausibleTrack(points: LatLngPoint[]): boolean {
  if (points.length < 20) return true; // troppo poche per giudicare: le limita il tetto giornaliero
  const groups = countComponents(points);
  // Misurato su giri simulati di 5–90 km a blocchi di 800 celle: al massimo 25 pezzi.
  return groups <= Math.max(12, Math.ceil(points.length / 15));
}

/** Giorno UTC (i limiti del database si azzerano a mezzanotte UTC). */
export function utcDay(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

/**
 * Consuma `amount` dal budget giornaliero `key` (tabella rate_limits, bucket per giorno UTC).
 * Restituisce false, senza consumare, se si supererebbe `limit`.
 */
export async function consumeDaily(
  db: D1Database,
  key: string,
  amount: number,
  limit: number,
  now = Date.now()
): Promise<{ ok: boolean; used: number }> {
  const day = utcDay(now);
  const bucketKey = `${key}:d${day}`;
  const row = await db
    .prepare('SELECT count FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ count: number }>();
  const used = row?.count ?? 0;
  if (used + amount > limit) return { ok: false, used };
  await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET count = count + excluded.count`
    )
    .bind(bucketKey, amount, (day + 2) * 86_400_000)
    .run();
  return { ok: true, used: used + amount };
}

/** Restituisce quanto usato oggi da un budget giornaliero (per il pannello di moderazione). */
export async function dailyUsed(db: D1Database, key: string, now = Date.now()): Promise<number> {
  const row = await db
    .prepare('SELECT count FROM rate_limits WHERE bucket_key = ?')
    .bind(`${key}:d${utcDay(now)}`)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Impronta della rete di provenienza, SOLO per i limiti giornalieri: l'IP non viene mai salvato.
 * È un hash con il segreto del server e il giorno: cambia ogni giorno, non si può risalire all'IP
 * e non permette di collegare giorni diversi. Vive nei contatori, che si cancellano dopo 48 ore.
 */
export async function networkTag(request: Request, secret: string, now = Date.now()): Promise<string | null> {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) return null;
  // IPv6: conta la rete /64 (una casa o un telefono), non il singolo indirizzo
  const net = ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
  const data = new TextEncoder().encode(`${secret}|${utcDay(now)}|${net}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Confronto a tempo costante del token di amministrazione. */
export function isAdmin(request: Request, adminToken: string | undefined): boolean {
  if (!adminToken || adminToken.length < 24) return false;
  const header = request.headers.get('Authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (given.length !== adminToken.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ adminToken.charCodeAt(i);
  return diff === 0;
}
