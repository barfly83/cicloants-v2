import {
  canonicalPublicKeyHash,
  generateNonce,
  signSessionToken,
  verifyNonceSignature,
  verifySessionToken,
} from './auth';
import { cellToLatLng, cellToParent, getResolution, isValidCell } from 'h3-js';
import { VALID_CATEGORIES, type Env, type PoiCategory } from './types';

/** Risoluzione H3 delle celle feromone (lato ~11 m) e di quelle aggregate (lato ~76 m). */
const FINE_RES = 12;
const COARSE_RES = 10;
const MAX_CELLS_PER_UPLOAD = 1000;
const H3_INDEX_RE = /^[0-9a-f]{15}$/;
/** Metri medi di percorso per cella res 12 (misurati: 15.5–16.9 m a seconda della direzione). */
const KM_PER_CELL = 0.0162;
const ALIAS_RE = /^[\p{L}\p{N} _.-]{3,24}$/u;

/** Tasso di evaporazione orario: "0" in fase di costruzione mappa (vedi wrangler.toml). */
function evaporationRate(env: Env): number {
  const r = Number(env.EVAPORATION_PER_HOUR ?? 0);
  return Number.isFinite(r) && r > 0 && r < 1 ? r : 0;
}

/** Espressione SQL del peso "attuale" di una cella (decadimento dall'ultimo aggiornamento). */
const DECAYED_WEIGHT_SQL = 'weight * pow(1 - ?, max(0, ? - updated_at) / 3600000.0)';

function parseBBox(url: URL): { s: number; w: number; n: number; e: number } | null {
  const keys = ['s', 'w', 'n', 'e'] as const;
  if (!keys.every((k) => url.searchParams.has(k))) return null;
  const [s, w, n, e] = keys.map((k) => Number(url.searchParams.get(k)));
  if (![s, w, n, e].every(Number.isFinite) || n <= s || e <= w) return null;
  return { s, w, n, e };
}

function monthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function baseHeaders(env: Env): HeadersInit {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
}

function json(data: unknown, env: Env, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...baseHeaders(env) },
  });
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    const text = await request.text();
    if (!text || text.length > 64_000) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function checkRateLimit(
  db: D1Database,
  key: string,
  limitPerHour: number
): Promise<boolean> {
  const now = Date.now();
  const hourBucket = Math.floor(now / 3_600_000);
  const bucketKey = `${key}:${hourBucket}`;
  const expiresAt = (hourBucket + 2) * 3_600_000;

  // Pulizia opportunistica leggera dei bucket scaduti (non blocca in caso di errore)
  await db.prepare('DELETE FROM rate_limits WHERE expires_at < ?').bind(now).run().catch(() => {});

  const row = await db
    .prepare('SELECT count FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ count: number }>();

  if (!row) {
    await db
      .prepare('INSERT INTO rate_limits (bucket_key, count, expires_at) VALUES (?, 1, ?)')
      .bind(bucketKey, expiresAt)
      .run();
    return true;
  }

  if (row.count >= limitPerHour) return false;
  await db
    .prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?')
    .bind(bucketKey)
    .run();
  return true;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders(env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/health' && request.method === 'GET') {
        return json({ ok: true, service: 'cicloants-api-v2', zeroPii: true }, env);
      }

      if (!env.JWT_SECRET && (path.startsWith('/api/auth/') || request.method === 'POST')) {
        return json({ error: 'JWT_SECRET non configurato sul Worker' }, env, 500);
      }

      // 1) Challenge anonima (riceve chiave pubblica ECDSA P-256, restituisce nonce monouso)
      if (path === '/api/auth/challenge' && request.method === 'POST') {
        const body = await readJson<{ publicKeyJwk?: JsonWebKey; alias?: string }>(request);
        if (!body?.publicKeyJwk) {
          return json({ error: 'JSON non valido o publicKeyJwk mancante' }, env, 400);
        }

        let pubHash: string;
        try {
          pubHash = await canonicalPublicKeyHash(body.publicKeyJwk);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : 'Chiave non valida' }, env, 400);
        }

        const allowed = await checkRateLimit(env.DB, `chal:${pubHash}`, 30);
        if (!allowed) return json({ error: 'Troppi tentativi di autenticazione, riprova più tardi' }, env, 429);

        const now = Date.now();
        await env.DB.prepare('DELETE FROM auth_nonces WHERE expires_at < ?').bind(now).run().catch(() => {});

        const safeAlias = (String(body.alias || '').trim() || `Formica-${pubHash.slice(0, 4)}`).slice(0, 24);
        const safeJwk = JSON.stringify({
          kty: 'EC',
          crv: 'P-256',
          x: body.publicKeyJwk.x,
          y: body.publicKeyJwk.y,
        });

        await env.DB.prepare(
          `INSERT INTO anon_identities (public_key_hash, public_key_jwk, alias, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(public_key_hash) DO NOTHING`
        )
          .bind(pubHash, safeJwk, safeAlias, now)
          .run();

        const nonce = generateNonce();
        await env.DB.prepare(
          'INSERT INTO auth_nonces (nonce, public_key_hash, expires_at) VALUES (?, ?, ?)'
        )
          .bind(nonce, pubHash, now + 5 * 60_000)
          .run();

        return json({ nonce, publicKeyHash: pubHash }, env);
      }

      // 2) Verifica firma nonce -> rilascia token di sessione breve
      if (path === '/api/auth/verify' && request.method === 'POST') {
        const body = await readJson<{
          publicKeyHash?: string;
          nonce?: string;
          signature?: string;
        }>(request);
        if (!body?.publicKeyHash || !body?.nonce || !body?.signature) {
          return json({ error: 'Parametri mancanti o JSON non valido' }, env, 400);
        }

        const nonceRow = await env.DB.prepare(
          'SELECT nonce, public_key_hash, expires_at FROM auth_nonces WHERE nonce = ?'
        )
          .bind(body.nonce)
          .first<{ nonce: string; public_key_hash: string; expires_at: number }>();

        if (!nonceRow || nonceRow.public_key_hash !== body.publicKeyHash || Date.now() > nonceRow.expires_at) {
          return json({ error: 'Nonce non valido o scaduto' }, env, 401);
        }

        // Consuma subito il nonce (anti-replay)
        await env.DB.prepare('DELETE FROM auth_nonces WHERE nonce = ?').bind(body.nonce).run();

        const identity = await env.DB.prepare(
          'SELECT public_key_jwk, alias FROM anon_identities WHERE public_key_hash = ?'
        )
          .bind(body.publicKeyHash)
          .first<{ public_key_jwk: string; alias: string }>();

        if (!identity) {
          return json({ error: 'Identità sconosciuta' }, env, 401);
        }

        const jwk = JSON.parse(identity.public_key_jwk) as JsonWebKey;
        const ok = await verifyNonceSignature(jwk, body.nonce, body.signature);
        if (!ok) {
          return json({ error: 'Firma non valida' }, env, 401);
        }

        const session = await signSessionToken(body.publicKeyHash, identity.alias, env.JWT_SECRET);
        return json(session, env);
      }

      // 3) Lettura celle feromoni per zona (pubblica, nessuna traccia grezza)
      //    ?s&w&n&e = bbox, ?res=12 dettaglio | 10 aggregato. I pesi restituiti sono già "attuali".
      if (path === '/api/pheromones' && request.method === 'GET') {
        const now = Date.now();
        const rate = evaporationRate(env);
        const bbox = parseBBox(url);
        const res = Number(url.searchParams.get('res')) === COARSE_RES ? COARSE_RES : FINE_RES;

        if (!bbox) {
          const rows = await env.DB.prepare(
            `SELECT h3, ${DECAYED_WEIGHT_SQL} AS weight, reports_count AS reportsCount, ? AS updatedAt
             FROM pheromone_cells WHERE res = ? ORDER BY updated_at DESC LIMIT 4000`
          )
            .bind(rate, now, now, FINE_RES)
            .all();
          return json({ cells: rows.results || [] }, env);
        }

        if (res === FINE_RES) {
          // Protezione: il dettaglio si chiede solo per zone piccole (vista ravvicinata)
          if ((bbox.n - bbox.s) * (bbox.e - bbox.w) > 0.25) {
            return json({ error: 'Zona troppo ampia per il dettaglio: usa res=10' }, env, 400);
          }
          const rows = await env.DB.prepare(
            `SELECT h3, ${DECAYED_WEIGHT_SQL} AS weight, reports_count AS reportsCount, ? AS updatedAt
             FROM pheromone_cells
             WHERE res = ? AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
             ORDER BY weight DESC LIMIT 15000`
          )
            .bind(rate, now, now, FINE_RES, bbox.s, bbox.n, bbox.w, bbox.e)
            .all();
          return json({ cells: rows.results || [] }, env);
        }

        const rows = await env.DB.prepare(
          `SELECT parent_h3 AS h3, sum(${DECAYED_WEIGHT_SQL}) AS weight,
                  sum(reports_count) AS reportsCount, ? AS updatedAt
           FROM pheromone_cells
           WHERE res = ? AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
           GROUP BY parent_h3
           ORDER BY weight DESC LIMIT 20000`
        )
          .bind(rate, now, now, FINE_RES, bbox.s, bbox.n, bbox.w, bbox.e)
          .all();
        return json({ cells: rows.results || [] }, env);
      }

      // 4) Deposito celle feromoni (solo incremento + rate limit) e statistiche anonime per la classifica
      if (path === '/api/pheromones' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);

        const allowed = await checkRateLimit(env.DB, `phero:${session.sub}`, 60);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);

        const body = await readJson<{ cells?: unknown; quality?: unknown; chunkIndex?: unknown }>(request);
        if (!body || !Array.isArray(body.cells)) {
          return json({ error: 'cells deve essere un array di indici H3' }, env, 400);
        }
        if (body.cells.length > MAX_CELLS_PER_UPLOAD) {
          return json({ error: `Massimo ${MAX_CELLS_PER_UPLOAD} celle per invio` }, env, 413);
        }

        const quality = Math.max(0.5, Math.min(1.5, Number(body.quality) || 1));
        const firstChunk = Number(body.chunkIndex ?? 0) === 0;
        const validCells = Array.from(
          new Set(
            body.cells.filter(
              (c): c is string =>
                typeof c === 'string' && H3_INDEX_RE.test(c) && isValidCell(c) && getResolution(c) === FINE_RES
            )
          )
        );
        if (validCells.length === 0) {
          return json({ accepted: 0, pioneer: 0 }, env);
        }

        const now = Date.now();
        const payload = JSON.stringify(
          validCells.map((h) => {
            const [lat, lng] = cellToLatLng(h);
            return { h, lat, lng, p: cellToParent(h, COARSE_RES) };
          })
        );

        // Celle mai visitate prima: "pioniere" (la formica esploratrice dell'ACO)
        const existing = await env.DB.prepare(
          'SELECT count(*) AS n FROM pheromone_cells WHERE h3 IN (SELECT json_extract(value, \'$.h\') FROM json_each(?))'
        )
          .bind(payload)
          .first<{ n: number }>();
        const pioneer = Math.max(0, validCells.length - (existing?.n ?? 0));

        // Un'unica query per tutte le celle (D1 free: max 50 query per richiesta).
        // Il vecchio peso viene fatto evaporare PRIMA di sommare il nuovo passaggio.
        await env.DB.prepare(
          `INSERT INTO pheromone_cells (h3, weight, reports_count, updated_at, lat, lng, res, parent_h3)
           SELECT json_extract(value, '$.h'), ?, 1, ?, json_extract(value, '$.lat'), json_extract(value, '$.lng'), ?,
                  json_extract(value, '$.p')
           FROM json_each(?) WHERE true
           ON CONFLICT(h3) DO UPDATE SET
             weight = pheromone_cells.weight * pow(1 - ?, max(0, excluded.updated_at - pheromone_cells.updated_at) / 3600000.0)
                      + excluded.weight,
             reports_count = pheromone_cells.reports_count + 1,
             updated_at = excluded.updated_at`
        )
          .bind(quality, now, FINE_RES, payload, evaporationRate(env))
          .run();

        // Statistiche: solo totali per identità anonima (km calcolati dal server dalle celle, non dichiarati)
        const km = validCells.length * KM_PER_CELL;
        const rides = firstChunk ? 1 : 0;
        await env.DB.prepare(
          `INSERT INTO rider_stats (public_key_hash, period, km, rides, cells, pioneer_cells, updated_at)
           VALUES (?1, 'all', ?2, ?3, ?4, ?5, ?6), (?1, ?7, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(public_key_hash, period) DO UPDATE SET
             km = km + excluded.km,
             rides = rides + excluded.rides,
             cells = cells + excluded.cells,
             pioneer_cells = pioneer_cells + excluded.pioneer_cells,
             updated_at = excluded.updated_at`
        )
          .bind(session.sub, km, rides, validCells.length, pioneer, now, monthKey(now))
          .run();

        return json({ accepted: validCells.length, pioneer }, env, 201);
      }

      // 4b) Classifica anonima delle formiche cicliste (?period=all|month)
      if (path === '/api/leaderboard' && request.method === 'GET') {
        const period = url.searchParams.get('period') === 'month' ? monthKey(Date.now()) : 'all';
        const rows = await env.DB.prepare(
          `SELECT s.public_key_hash AS id, COALESCE(i.alias, 'Formica') AS alias,
                  round(s.km, 1) AS km, s.rides, s.cells, s.pioneer_cells AS pioneerCells
           FROM rider_stats s
           LEFT JOIN anon_identities i ON i.public_key_hash = s.public_key_hash
           WHERE s.period = ?
           ORDER BY s.km DESC LIMIT 50`
        )
          .bind(period)
          .all<{ id: string; alias: string; km: number; rides: number; cells: number; pioneerCells: number }>();

        // Non si espone l'impronta della chiave: solo un flag "sei tu" se la richiesta è autenticata
        const session = env.JWT_SECRET
          ? await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET)
          : null;
        let me: unknown = null;
        if (session) {
          const mine = await env.DB.prepare(
            `SELECT round(km, 1) AS km, rides, cells, pioneer_cells AS pioneerCells,
                    (SELECT count(*) + 1 FROM rider_stats o WHERE o.period = s.period AND o.km > s.km) AS rank
             FROM rider_stats s WHERE s.public_key_hash = ? AND s.period = ?`
          )
            .bind(session.sub, period)
            .first();
          me = mine;
        }

        return json(
          {
            period,
            riders: (rows.results || []).map(({ id, ...r }) => ({ ...r, isMe: session?.sub === id })),
            me,
          },
          env
        );
      }

      // 4c) Cambio pseudonimo (l'unico dato "personale" è un nome scelto liberamente)
      if (path === '/api/profile/alias' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);
        const allowed = await checkRateLimit(env.DB, `alias:${session.sub}`, 10);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);
        const body = await readJson<{ alias?: unknown }>(request);
        const alias = String(body?.alias ?? '').trim().replace(/\s+/g, ' ');
        if (!ALIAS_RE.test(alias)) {
          return json({ error: 'Pseudonimo non valido (3–24 caratteri: lettere, numeri, spazi, . _ -)' }, env, 400);
        }
        await env.DB.prepare('UPDATE anon_identities SET alias = ? WHERE public_key_hash = ?')
          .bind(alias, session.sub)
          .run();
        return json({ alias }, env);
      }

      // 5) Lettura POI comunitari
      if (path === '/api/pois' && request.method === 'GET') {
        const s = Number(url.searchParams.get('s'));
        const w = Number(url.searchParams.get('w'));
        const n = Number(url.searchParams.get('n'));
        const e = Number(url.searchParams.get('e'));
        const hasBbox =
          url.searchParams.has('s') &&
          [s, w, n, e].every((v) => Number.isFinite(v)) &&
          n > s &&
          e > w;

        const stmt = hasBbox
          ? env.DB.prepare(
              `SELECT p.id, p.lat, p.lng, p.category, p.description, p.upvotes,
                      p.created_at AS createdAt, COALESCE(i.alias, 'Formica') AS authorAlias
               FROM pois p
               LEFT JOIN anon_identities i ON i.public_key_hash = p.author_hash
               WHERE p.lat BETWEEN ? AND ? AND p.lng BETWEEN ? AND ?
               ORDER BY p.created_at DESC LIMIT 500`
            ).bind(s, n, w, e)
          : env.DB.prepare(
              `SELECT p.id, p.lat, p.lng, p.category, p.description, p.upvotes,
                      p.created_at AS createdAt, COALESCE(i.alias, 'Formica') AS authorAlias
               FROM pois p
               LEFT JOIN anon_identities i ON i.public_key_hash = p.author_hash
               ORDER BY p.created_at DESC LIMIT 500`
            );

        const res = await stmt.all();
        return json({ pois: res.results || [] }, env);
      }

      // 6) Pubblicazione POI (dopo revisione post-pedalata)
      if (path === '/api/pois' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);

        const allowed = await checkRateLimit(env.DB, `poi:${session.sub}`, 30);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);

        const body = await readJson<{
          lat?: unknown;
          lng?: unknown;
          category?: unknown;
          description?: unknown;
        }>(request);
        if (!body) return json({ error: 'JSON non valido' }, env, 400);

        const lat = Number(body.lat);
        const lng = Number(body.lng);
        const category = String(body.category || '') as PoiCategory;
        const description = String(body.description || '').trim().slice(0, 400);

        if (!Number.isFinite(lat) || lat < -85 || lat > 85 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
          return json({ error: 'Coordinate non valide' }, env, 400);
        }
        if (!VALID_CATEGORIES.has(category)) {
          return json({ error: 'Categoria non valida' }, env, 400);
        }
        if (description.length < 3) {
          return json({ error: 'Descrizione troppo breve (min 3 caratteri)' }, env, 400);
        }

        const id = crypto.randomUUID();
        const createdAt = Date.now();
        await env.DB.prepare(
          `INSERT INTO pois (id, author_hash, lat, lng, category, description, upvotes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
        )
          .bind(id, session.sub, lat, lng, category, description, createdAt)
          .run();

        return json(
          {
            poi: {
              id,
              lat,
              lng,
              category,
              description,
              upvotes: 0,
              createdAt,
              authorAlias: session.alias,
            },
          },
          env,
          201
        );
      }

      // 7) Upvote anonimo unico per POI
      const upvoteMatch = path.match(/^\/api\/pois\/([^/]+)\/upvote$/);
      if (upvoteMatch && request.method === 'POST') {
        const poiId = upvoteMatch[1];
        if (!UUID_RE.test(poiId)) {
          return json({ error: 'ID POI non valido' }, env, 400);
        }

        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);

        const allowed = await checkRateLimit(env.DB, `vote:${session.sub}`, 60);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);

        const exists = await env.DB.prepare('SELECT id, upvotes FROM pois WHERE id = ?')
          .bind(poiId)
          .first<{ id: string; upvotes: number }>();
        if (!exists) return json({ error: 'POI non trovato' }, env, 404);

        const inserted = await env.DB.prepare(
          `INSERT OR IGNORE INTO poi_votes (poi_id, voter_hash, created_at) VALUES (?, ?, ?)`
        )
          .bind(poiId, session.sub, Date.now())
          .run();

        if ((inserted.meta?.changes ?? 0) > 0) {
          await env.DB.prepare('UPDATE pois SET upvotes = upvotes + 1 WHERE id = ?')
            .bind(poiId)
            .run();
          return json({ id: poiId, upvotes: exists.upvotes + 1, voted: true }, env);
        }

        return json({ id: poiId, upvotes: exists.upvotes, voted: false }, env);
      }

      return json({ error: 'Endpoint non trovato' }, env, 404);
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : 'Errore interno del server' },
        env,
        500
      );
    }
  },
};
