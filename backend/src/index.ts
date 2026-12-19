import {
  canonicalPublicKeyHash,
  generateNonce,
  signSessionToken,
  verifyNonceSignature,
  verifySessionToken,
} from './auth';
import { VALID_CATEGORIES, type Env, type PoiCategory } from './types';

const MAX_CELLS_PER_UPLOAD = 250;
const H3_INDEX_RE = /^[0-9a-f]{15}$/;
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

      // 3) Lettura celle feromoni aggregate (pubblica, nessuna traccia grezza)
      if (path === '/api/pheromones' && request.method === 'GET') {
        const res = await env.DB.prepare(
          `SELECT h3, weight, reports_count AS reportsCount, updated_at AS updatedAt
           FROM pheromone_cells
           ORDER BY updated_at DESC
           LIMIT 4000`
        ).all();
        return json({ cells: res.results || [] }, env);
      }

      // 4) Deposito celle feromoni (append/increment only + rate limit)
      if (path === '/api/pheromones' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);

        const allowed = await checkRateLimit(env.DB, `phero:${session.sub}`, 20);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);

        const body = await readJson<{ cells?: unknown; quality?: unknown }>(request);
        if (!body || !Array.isArray(body.cells)) {
          return json({ error: 'cells deve essere un array di indici H3' }, env, 400);
        }

        const quality = Math.max(0.5, Math.min(1.5, Number(body.quality) || 1));
        const validCells = Array.from(
          new Set(
            body.cells
              .filter((c): c is string => typeof c === 'string' && H3_INDEX_RE.test(c))
              .slice(0, MAX_CELLS_PER_UPLOAD)
          )
        );
        if (validCells.length === 0) {
          return json({ accepted: 0 }, env);
        }

        const now = Date.now();
        const stmts = validCells.map((h3) =>
          env.DB.prepare(
            `INSERT INTO pheromone_cells (h3, weight, reports_count, updated_at)
             VALUES (?, ?, 1, ?)
             ON CONFLICT(h3) DO UPDATE SET
               weight = weight + excluded.weight,
               reports_count = reports_count + 1,
               updated_at = excluded.updated_at`
          ).bind(h3, quality, now)
        );
        await env.DB.batch(stmts);
        return json({ accepted: validCells.length }, env, 201);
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
