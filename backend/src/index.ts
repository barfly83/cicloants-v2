import {
  canonicalPublicKeyHash,
  generateNonce,
  signSessionToken,
  verifyNonceSignature,
  verifySessionToken,
} from './auth';
import { cellToLatLng, cellToParent, getResolution, isValidCell } from 'h3-js';
import { VALID_CATEGORIES, type Env, type PoiCategory } from './types';
import { plausibleRideSpeedKmh } from './stats';
import { DIR_COLUMNS, eachDir, readMasks, withDirection } from './directions';
import { OVERVIEW_MAX_AGE_MS, buildOverview } from './overview';
import { DAILY_CONTACT_GLOBAL, DAILY_CONTACT_PER_NET, checkContact, sendContactIssue } from './contact';
import { COARSE_TILE_PER_DEG, FINE_TILE_PER_DEG, coarseTile, fineTile, tilesInBBox } from './tiles';
import {
  DAILY_CELLS_GLOBAL,
  DAILY_CELLS_NEW_IDENTITY,
  DAILY_CELLS_PER_NET,
  DAILY_NEW_IDENTITIES_PER_NET,
  DAILY_CELLS_PER_IDENTITY,
  DEPOSIT_LOG_DAYS,
  consumeDaily,
  dailyUsed,
  isAdmin,
  isPlausibleTrack,
  networkTag,
} from './abuse';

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
/** Giorno per la classifica giornaliera: ora italiana, "AAAA-MM-GG". */
const ROME_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' });
function dayKey(ms: number): string {
  return ROME_DAY.format(new Date(ms));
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

/** Profilo anonimo e suo stato (bloccato? creato da quando?). */
async function identityStatus(
  db: D1Database,
  hash: string
): Promise<{ banned: boolean; createdAt: number } | null> {
  const row = await db
    .prepare('SELECT banned_at, created_at FROM anon_identities WHERE public_key_hash = ?')
    .bind(hash)
    .first<{ banned_at: number | null; created_at: number }>();
  return row ? { banned: row.banned_at != null, createdAt: row.created_at } : null;
}

const BANNED_MSG = 'Profilo sospeso per uso scorretto. Se pensi sia un errore, scrivi a chi gestisce CicloAnts.';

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

      // Modulo di contatto del sito: il messaggio diventa una issue in un repository GitHub privato
      if (path === '/api/contact' && request.method === 'POST') {
        if (!env.GITHUB_CONTACT_TOKEN || !env.CONTACT_REPO || !env.JWT_SECRET) {
          return json({ error: 'Il modulo di contatto non è ancora attivo. Riprova più tardi.' }, env, 503);
        }
        const body = await readJson<Record<string, unknown>>(request);
        if (!body) return json({ error: 'Richiesta non valida' }, env, 400);
        const check = checkContact(body);
        if (!check.ok) return json({ error: check.error }, env, 400);
        if (check.spam) return json({ ok: true }, env); // trappola: nessun inoltro, nessun indizio
        const now = Date.now();
        const net = await networkTag(request, env.JWT_SECRET, now);
        if (net && !(await consumeDaily(env.DB, `contact:${net}`, 1, DAILY_CONTACT_PER_NET, now)).ok) {
          return json({ error: 'Hai già scritto diversi messaggi oggi: riprova domani.' }, env, 429);
        }
        if (!(await consumeDaily(env.DB, 'contact:all', 1, DAILY_CONTACT_GLOBAL, now)).ok) {
          return json({ error: 'Oggi sono arrivati molti messaggi: riprova domani.' }, env, 429);
        }
        const sent = await sendContactIssue(env.CONTACT_REPO, env.GITHUB_CONTACT_TOKEN, check.value);
        if (!sent) return json({ error: 'Invio non riuscito. Riprova tra qualche minuto.' }, env, 502);
        return json({ ok: true }, env);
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

        const created = await env.DB.prepare(
          `INSERT INTO anon_identities (public_key_hash, public_key_jwk, alias, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(public_key_hash) DO NOTHING`
        )
          .bind(pubHash, safeJwk, safeAlias, now)
          .run();

        // Anti-abuso: pochi profili nuovi al giorno dalla stessa rete (contro i profili usa e getta)
        if ((created.meta?.changes ?? 0) > 0) {
          const net = await networkTag(request, env.JWT_SECRET, now);
          if (net) {
            const quota = await consumeDaily(env.DB, `newid:${net}`, 1, DAILY_NEW_IDENTITIES_PER_NET, now);
            if (!quota.ok) {
              await env.DB.prepare('DELETE FROM anon_identities WHERE public_key_hash = ?').bind(pubHash).run();
              return json(
                { error: 'Troppi profili nuovi creati oggi da questa rete: riprova domani.', code: 'daily_newid' },
                env,
                429
              );
            }
          }
        }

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
          'SELECT public_key_jwk, alias, banned_at FROM anon_identities WHERE public_key_hash = ?'
        )
          .bind(body.publicKeyHash)
          .first<{ public_key_jwk: string; alias: string; banned_at: number | null }>();

        if (!identity) {
          return json({ error: 'Identità sconosciuta' }, env, 401);
        }
        if (identity.banned_at != null) {
          return json({ error: BANNED_MSG, code: 'banned' }, env, 403);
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
      // Vista da lontano: tutta la mappa in esagoni grandi (res 4–6), ricalcolata al massimo ogni 10 minuti
      if (path === '/api/pheromones/overview' && request.method === 'GET') {
        const now = Date.now();
        const cached = await env.DB.prepare('SELECT data, updated_at FROM overview_cache WHERE id = 1').first<{
          data: string;
          updated_at: number;
        }>();
        let data = cached && now - cached.updated_at < OVERVIEW_MAX_AGE_MS ? cached.data : null;
        if (!data) {
          const rows = await env.DB.prepare('SELECT h3, weight FROM pheromone_coarse').all<{ h3: string; weight: number }>();
          data = JSON.stringify({ updatedAt: now, cells: buildOverview(rows.results ?? []) });
          await env.DB.prepare(
            `INSERT INTO overview_cache (id, data, updated_at) VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
          )
            .bind(data, now)
            .run();
        }
        return new Response(data, {
          headers: { ...baseHeaders(env), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' },
        });
      }

      if (path === '/api/pheromones' && request.method === 'GET') {
        const now = Date.now();
        const rate = evaporationRate(env);
        const bbox = parseBBox(url);
        const res = Number(url.searchParams.get('res')) === COARSE_RES ? COARSE_RES : FINE_RES;

        // Serve sempre una zona: leggere tutta la tabella costerebbe troppo
        if (!bbox) return json({ error: 'Indica la zona (s, w, n, e)' }, env, 400);

        if (res === FINE_RES) {
          // Protezione: il dettaglio si chiede solo per zone piccole (vista ravvicinata)
          if ((bbox.n - bbox.s) * (bbox.e - bbox.w) > 0.25) {
            return json({ error: 'Zona troppo ampia per il dettaglio: usa res=10' }, env, 400);
          }
          // Solo i riquadri da ~2 km che coprono la zona (indice res, tile)
          const tiles = tilesInBBox(bbox, FINE_TILE_PER_DEG);
          if (!tiles) return json({ error: 'Zona troppo ampia per il dettaglio: usa res=10' }, env, 400);
          const rows = await env.DB.prepare(
            `SELECT h3, ${DECAYED_WEIGHT_SQL} AS weight, reports_count AS reportsCount, ? AS updatedAt,
                    weight AS raw, ${DIR_COLUMNS}
             FROM pheromone_cells
             WHERE res = ? AND tile IN (SELECT value FROM json_each(?))
               AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
             ORDER BY weight DESC LIMIT 15000`
          )
            .bind(rate, now, now, FINE_RES, JSON.stringify(tiles), bbox.s, bbox.n, bbox.w, bbox.e)
            .all<Record<string, unknown>>();
          // Verso di percorrenza per cella ("settore:percento"), solo dove è noto
          return json({ cells: (rows.results || []).map(withDirection) }, env);
        }

        // Vista da lontano: esagoni già sommati (tabella pheromone_coarse), riquadri da ~10 km
        const tiles = tilesInBBox(bbox, COARSE_TILE_PER_DEG);
        if (!tiles) return json({ error: 'Zona troppo ampia' }, env, 400);
        const rows = await env.DB.prepare(
          `SELECT h3, ${DECAYED_WEIGHT_SQL} AS weight, reports_count AS reportsCount, ? AS updatedAt
           FROM pheromone_coarse
           WHERE tile IN (SELECT value FROM json_each(?)) AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
           ORDER BY weight DESC LIMIT 20000`
        )
          .bind(rate, now, now, JSON.stringify(tiles), bbox.s, bbox.n, bbox.w, bbox.e)
          .all();
        return json({ cells: rows.results || [] }, env);
      }

      // 4) Deposito celle feromoni (solo incremento + rate limit) e statistiche anonime per la classifica
      if (path === '/api/pheromones' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);

        const allowed = await checkRateLimit(env.DB, `phero:${session.sub}`, 60);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);

        // Il token dura 24 ore: il blocco va controllato anche qui
        const who = await identityStatus(env.DB, session.sub);
        if (!who || who.banned) return json({ error: BANNED_MSG, code: 'banned' }, env, 403);

        const body = await readJson<{
          cells?: unknown;
          dirs?: unknown;
          quality?: unknown;
          chunkIndex?: unknown;
          rideId?: unknown;
          movingSec?: unknown;
          distanceM?: unknown;
        }>(request);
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
        // Verso di percorrenza: maschera di bit dei settori (0 = sconosciuto, app non aggiornate)
        const masks = readMasks(body.cells, body.dirs);
        const located = validCells.map((h) => {
          const [lat, lng] = cellToLatLng(h);
          return { h, lat, lng, p: cellToParent(h, COARSE_RES), m: masks.get(h) ?? 0, t: fineTile(lat, lng) };
        });

        // Anti-abuso 1: una traccia vera è fatta di celle contigue, non di celle sparse
        if (!isPlausibleTrack(located)) {
          return json(
            { error: 'Traccia non plausibile: le celle non formano un percorso continuo.', code: 'implausible' },
            env,
            422
          );
        }

        // Anti-abuso 2: tetti giornalieri, prima per profilo (più basso nelle prime 24 ore), poi per la colonia
        const isNew = now - who.createdAt < 86_400_000;
        const myLimit = isNew ? DAILY_CELLS_NEW_IDENTITY : DAILY_CELLS_PER_IDENTITY;
        const mine = await consumeDaily(env.DB, `cells:${session.sub}`, validCells.length, myLimit, now);
        if (!mine.ok) {
          return json(
            {
              error: isNew
                ? 'Limite giornaliero per i profili nuovi raggiunto: il resto si deposita domani.'
                : 'Limite giornaliero di feromoni raggiunto: il resto si deposita domani.',
              code: 'daily_identity',
            },
            env,
            429
          );
        }
        const net = await networkTag(request, env.JWT_SECRET, now);
        if (net) {
          const fromNet = await consumeDaily(env.DB, `cellsnet:${net}`, validCells.length, DAILY_CELLS_PER_NET, now);
          if (!fromNet.ok) {
            return json(
              { error: 'Limite giornaliero di feromoni raggiunto: il resto si deposita domani.', code: 'daily_identity' },
              env,
              429
            );
          }
        }
        const colony = await consumeDaily(env.DB, 'cells:all', validCells.length, DAILY_CELLS_GLOBAL, now);
        if (!colony.ok) {
          return json(
            { error: 'La colonia ha raggiunto il limite di oggi: il deposito riparte domani.', code: 'daily_global' },
            env,
            503
          );
        }

        const payload = JSON.stringify(located);

        // Celle mai visitate prima: "pioniere" (la formica esploratrice dell'ACO)
        const existing = await env.DB.prepare(
          'SELECT count(*) AS n FROM pheromone_cells WHERE h3 IN (SELECT json_extract(value, \'$.h\') FROM json_each(?))'
        )
          .bind(payload)
          .first<{ n: number }>();
        const pioneer = Math.max(0, validCells.length - (existing?.n ?? 0));

        // Un'unica query per tutte le celle (D1 free: max 50 query per richiesta).
        // Il vecchio peso viene fatto evaporare PRIMA di sommare il nuovo passaggio.
        // Il peso conta una volta per cella; il verso va nei settori della maschera.
        const decay = 'pow(1 - ?5, max(0, excluded.updated_at - pheromone_cells.updated_at) / 3600000.0)';
        await env.DB.prepare(
          `INSERT INTO pheromone_cells (h3, weight, reports_count, updated_at, lat, lng, res, parent_h3, tile, ${DIR_COLUMNS})
           SELECT json_extract(value, '$.h'), ?1, 1, ?2, json_extract(value, '$.lat'), json_extract(value, '$.lng'), ?3,
                  json_extract(value, '$.p'), json_extract(value, '$.t'),
                  ${eachDir((_, k) => `?1 * ((json_extract(value, '$.m') >> ${k}) & 1)`)}
           FROM json_each(?4) WHERE true
           ON CONFLICT(h3) DO UPDATE SET
             weight = pheromone_cells.weight * ${decay} + excluded.weight,
             ${eachDir((c) => `${c} = pheromone_cells.${c} * ${decay} + excluded.${c}`)},
             reports_count = pheromone_cells.reports_count + 1,
             updated_at = excluded.updated_at`
        )
          .bind(quality, now, FINE_RES, payload, evaporationRate(env))
          .run();

        // Esagoni della vista da lontano: ognuno riceve il peso delle sue celle fini di questo invio
        const byParent = new Map<string, number>();
        for (const c of located) byParent.set(c.p, (byParent.get(c.p) ?? 0) + 1);
        const coarsePayload = JSON.stringify(
          Array.from(byParent, ([h, n]) => {
            const [lat, lng] = cellToLatLng(h);
            return { h, n, lat, lng, t: coarseTile(lat, lng) };
          })
        );
        await env.DB.prepare(
          `INSERT INTO pheromone_coarse (h3, weight, reports_count, updated_at, lat, lng, tile)
           SELECT json_extract(value, '$.h'), ?1 * json_extract(value, '$.n'), json_extract(value, '$.n'), ?2,
                  json_extract(value, '$.lat'), json_extract(value, '$.lng'), json_extract(value, '$.t')
           FROM json_each(?3) WHERE true
           ON CONFLICT(h3) DO UPDATE SET
             weight = pheromone_coarse.weight
                      * pow(1 - ?4, max(0, excluded.updated_at - pheromone_coarse.updated_at) / 3600000.0)
                      + excluded.weight,
             reports_count = pheromone_coarse.reports_count + excluded.reports_count,
             updated_at = excluded.updated_at`
        )
          .bind(quality, now, coarsePayload, evaporationRate(env))
          .run();

        // Statistiche: solo totali per identità anonima (km calcolati dal server dalle celle, non dichiarati)
        const km = validCells.length * KM_PER_CELL;
        const rides = firstChunk ? 1 : 0;
        await env.DB.prepare(
          `INSERT INTO rider_stats (public_key_hash, period, km, rides, cells, pioneer_cells, updated_at)
           VALUES (?1, 'all', ?2, ?3, ?4, ?5, ?6), (?1, ?7, ?2, ?3, ?4, ?5, ?6), (?1, ?8, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(public_key_hash, period) DO UPDATE SET
             km = km + excluded.km,
             rides = rides + excluded.rides,
             cells = cells + excluded.cells,
             pioneer_cells = pioneer_cells + excluded.pioneer_cells,
             updated_at = excluded.updated_at`
        )
          .bind(session.sub, km, rides, validCells.length, pioneer, now, monthKey(now), dayKey(now))
          .run();
        // Classifica giornaliera: le righe dei giorni passati non servono più (si tiene ieri)
        if (firstChunk) {
          await env.DB.prepare("DELETE FROM rider_stats WHERE length(period) = 10 AND period < ?")
            .bind(dayKey(now - 2 * 86_400_000))
            .run()
            .catch(() => {});
        }

        // Anti-abuso 3: registro dei depositi per 30 giorni (solo per poter annullare i feromoni
        // di un profilo bloccato); le righe più vecchie si cancellano qui.
        // Per le classifiche "pedalata più lunga" e "più veloce": a quale uscita appartiene l'invio
        // (codice casuale creato sul telefono) e, per la media, tempo in movimento e distanza.
        const rideId = typeof body.rideId === 'string' && UUID_RE.test(body.rideId) ? body.rideId : null;
        const movingSec = Number(body.movingSec);
        const distanceM = Number(body.distanceM);
        await env.DB.prepare(
          `INSERT INTO deposit_log (public_key_hash, created_at, quality, cells, pioneer, ride_id, moving_sec, distance_m, dirs)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            session.sub,
            now,
            quality,
            JSON.stringify(validCells),
            pioneer,
            rideId,
            Number.isFinite(movingSec) && movingSec > 0 ? Math.min(movingSec, 86_400) : null,
            Number.isFinite(distanceM) && distanceM > 0 ? Math.min(distanceM, 1_000_000) : null,
            located.some((c) => c.m) ? JSON.stringify(located.map((c) => c.m)) : null
          )
          .run();

        // Uscita intera = tutti i suoi invii (un'uscita lunga arriva a blocchi)
        let rideKm = validCells.length * KM_PER_CELL;
        let rideSpeed = 0;
        if (rideId) {
          const ride = await env.DB.prepare(
            `SELECT sum(json_array_length(cells)) AS cells, max(moving_sec) AS sec, max(distance_m) AS dist
             FROM deposit_log WHERE public_key_hash = ? AND ride_id = ?`
          )
            .bind(session.sub, rideId)
            .first<{ cells: number; sec: number | null; dist: number | null }>();
          rideKm = (ride?.cells ?? validCells.length) * KM_PER_CELL;
          rideSpeed = plausibleRideSpeedKmh(rideKm, ride?.dist ?? 0, ride?.sec ?? 0);
        }
        await env.DB.prepare(
          `UPDATE rider_stats SET best_ride_km = max(best_ride_km, ?), best_speed_kmh = max(best_speed_kmh, ?)
           WHERE public_key_hash = ? AND period IN ('all', ?, ?)`
        )
          .bind(rideKm, rideSpeed, session.sub, monthKey(now), dayKey(now))
          .run();
        await env.DB.prepare('DELETE FROM deposit_log WHERE created_at < ?')
          .bind(now - DEPOSIT_LOG_DAYS * 86_400_000)
          .run()
          .catch(() => {});

        return json({ accepted: validCells.length, pioneer }, env, 201);
      }

      // 4b) Verso per le uscite inviate prima che esistesse: il telefono rimanda le celle dell'uscita
      //     con il verso; si aggiorna SOLO il verso delle celle già esistenti (il peso non cambia,
      //     e un settore non può superare il peso della cella). Un'uscita una volta sola (lo ricorda il telefono).
      if (path === '/api/pheromones/directions' && request.method === 'POST') {
        const session = await verifySessionToken(request.headers.get('Authorization'), env.JWT_SECRET);
        if (!session) return json({ error: 'Non autenticato' }, env, 401);
        const allowed = await checkRateLimit(env.DB, `dirs:${session.sub}`, 60);
        if (!allowed) return json({ error: 'Limite orario raggiunto' }, env, 429);
        const who = await identityStatus(env.DB, session.sub);
        if (!who || who.banned) return json({ error: BANNED_MSG, code: 'banned' }, env, 403);

        const body = await readJson<{ cells?: unknown; dirs?: unknown; quality?: unknown }>(request);
        if (!body || !Array.isArray(body.cells) || !Array.isArray(body.dirs)) {
          return json({ error: 'cells e dirs devono essere array' }, env, 400);
        }
        if (body.cells.length > MAX_CELLS_PER_UPLOAD) {
          return json({ error: `Massimo ${MAX_CELLS_PER_UPLOAD} celle per invio` }, env, 413);
        }
        const quality = Math.max(0.5, Math.min(1.5, Number(body.quality) || 1));
        const masks = readMasks(body.cells, body.dirs);
        const located = Array.from(masks.entries())
          .filter(([h, m]) => m > 0 && H3_INDEX_RE.test(h) && isValidCell(h) && getResolution(h) === FINE_RES)
          .map(([h, m]) => {
            const [lat, lng] = cellToLatLng(h);
            return { h, lat, lng, m };
          });
        if (located.length === 0) return json({ updated: 0 }, env);
        if (!isPlausibleTrack(located)) {
          return json({ error: 'Traccia non plausibile.', code: 'implausible' }, env, 422);
        }
        const now = Date.now();
        const mine = await consumeDaily(env.DB, `dirs:${session.sub}`, located.length, DAILY_CELLS_PER_IDENTITY, now);
        if (!mine.ok) return json({ error: 'Limite giornaliero raggiunto: riprova domani.', code: 'daily_identity' }, env, 429);

        const res = await env.DB.prepare(
          `UPDATE pheromone_cells
           SET ${eachDir((c, k) => `${c} = min(weight, ${c} + ?1 * ((x.m >> ${k}) & 1))`)}
           FROM (SELECT json_extract(value, '$.h') AS h, json_extract(value, '$.m') AS m FROM json_each(?2)) AS x
           WHERE pheromone_cells.h3 = x.h`
        )
          .bind(quality, JSON.stringify(located.map(({ h, m }) => ({ h, m }))))
          .run();
        return json({ updated: res.meta?.changes ?? 0 }, env);
      }

      // 4b) Classifica anonima delle formiche cicliste (?period=all|month)
      if (path === '/api/leaderboard' && request.method === 'GET') {
        const p = url.searchParams.get('period');
        const period = p === 'month' ? monthKey(Date.now()) : p === 'day' ? dayKey(Date.now()) : 'all';
        const rows = await env.DB.prepare(
          `SELECT s.public_key_hash AS id, COALESCE(i.alias, 'Formica') AS alias,
                  round(s.km, 1) AS km, s.rides, s.cells, s.pioneer_cells AS pioneerCells
           FROM rider_stats s
           LEFT JOIN anon_identities i ON i.public_key_hash = s.public_key_hash
           WHERE s.period = ? AND i.banned_at IS NULL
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

        // Altre classifiche dello stesso periodo: pedalata più lunga, più veloce, più uscite
        const board = async (column: 'best_ride_km' | 'best_speed_kmh' | 'rides') => {
          const r = await env.DB.prepare(
            `SELECT s.public_key_hash AS id, COALESCE(i.alias, 'Formica') AS alias, round(s.${column}, 1) AS value
             FROM rider_stats s LEFT JOIN anon_identities i ON i.public_key_hash = s.public_key_hash
             WHERE s.period = ? AND i.banned_at IS NULL AND s.${column} > 0
             ORDER BY s.${column} DESC LIMIT 10`
          )
            .bind(period)
            .all<{ id: string; alias: string; value: number }>();
          return (r.results || []).map(({ id, ...x }) => ({ ...x, isMe: session?.sub === id }));
        };
        const [longest, fastest, mostRides] = await Promise.all([
          board('best_ride_km'),
          board('best_speed_kmh'),
          board('rides'),
        ]);
        // Quante formiche ha la colonia (solo conteggi, nessun dato personale)
        const colony = await env.DB.prepare(
          `SELECT (SELECT count(*) FROM anon_identities WHERE banned_at IS NULL) AS ants,
                  (SELECT count(*) FROM rider_stats WHERE period = 'all') AS depositors,
                  (SELECT count(*) FROM rider_stats WHERE period = ?) AS activeMonth,
                  (SELECT count(*) FROM rider_stats WHERE period = ?) AS activeToday`
        )
          .bind(monthKey(Date.now()), dayKey(Date.now()))
          .first<{ ants: number; depositors: number; activeMonth: number; activeToday: number }>();

        return json(
          {
            period,
            riders: (rows.results || []).map(({ id, ...r }) => ({ ...r, isMe: session?.sub === id })),
            me,
            boards: { longest, fastest, rides: mostRides },
            colony,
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
        const poiAuthor = await identityStatus(env.DB, session.sub);
        if (!poiAuthor || poiAuthor.banned) return json({ error: BANNED_MSG, code: 'banned' }, env, 403);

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

      // 8) Moderazione (solo con ADMIN_TOKEN, vedi docs/moderazione.md)
      if (path.startsWith('/api/admin/')) {
        if (!isAdmin(request, env.ADMIN_TOKEN)) return json({ error: 'Endpoint non trovato' }, env, 404);
        const now = Date.now();

        // Chi ha depositato di più nelle ultime ore (per individuare abusi)
        if (path === '/api/admin/recent' && request.method === 'GET') {
          const hours = Math.min(24 * DEPOSIT_LOG_DAYS, Math.max(1, Number(url.searchParams.get('hours')) || 48));
          const rows = await env.DB.prepare(
            `SELECT l.public_key_hash AS hash, i.alias, i.created_at AS identityCreatedAt, i.banned_at AS bannedAt,
                    count(*) AS uploads, sum(json_array_length(l.cells)) AS cells, sum(l.pioneer) AS pioneer,
                    min(l.created_at) AS firstAt, max(l.created_at) AS lastAt
             FROM deposit_log l LEFT JOIN anon_identities i ON i.public_key_hash = l.public_key_hash
             WHERE l.created_at > ?
             GROUP BY l.public_key_hash ORDER BY cells DESC LIMIT 100`
          )
            .bind(now - hours * 3_600_000)
            .all();
          return json(
            {
              hours,
              colonyCellsToday: await dailyUsed(env.DB, 'cells:all', now),
              colonyDailyLimit: DAILY_CELLS_GLOBAL,
              identities: rows.results ?? [],
            },
            env
          );
        }

        const body = (await readJson<{ hash?: unknown; alias?: unknown; revert?: unknown }>(request)) ?? {};
        const hash = String(body.hash ?? '');
        if (path !== '/api/admin/poi' && !/^[0-9a-f]{64}$/.test(hash)) {
          return json({ error: 'hash del profilo mancante o non valido' }, env, 400);
        }

        // Blocca un profilo; con revert: true annulla anche i suoi feromoni (a blocchi di 12 invii: D1 gratuito consente 50 query per richiesta)
        if (path === '/api/admin/ban' && request.method === 'POST') {
          await env.DB.prepare('UPDATE anon_identities SET banned_at = coalesce(banned_at, ?) WHERE public_key_hash = ?')
            .bind(now, hash)
            .run();
          await env.DB.prepare('DELETE FROM rider_stats WHERE public_key_hash = ?').bind(hash).run();
          await env.DB.prepare('DELETE FROM pois WHERE author_hash = ?').bind(hash).run();
          let reverted = 0;
          const touchedParents = new Set<string>();
          const touchedTiles = new Set<number>();
          if (body.revert === true) {
            const logs = await env.DB.prepare(
              'SELECT id, created_at, quality, cells, dirs FROM deposit_log WHERE public_key_hash = ? ORDER BY id LIMIT 12'
            )
              .bind(hash)
              .all<{ id: number; created_at: number; quality: number; cells: string; dirs: string | null }>();
            for (const log of logs.results ?? []) {
              // Celle passate solo da questo profilo: si tolgono; le altre perdono il suo contributo
              await env.DB.prepare(
                'DELETE FROM pheromone_cells WHERE reports_count <= 1 AND h3 IN (SELECT value FROM json_each(?))'
              )
                .bind(log.cells)
                .run();
              // Peso e versi di quel deposito, con l'evaporazione avvenuta da allora
              const cellList = JSON.parse(log.cells) as string[];
              for (const h of cellList) {
                const [lat, lng] = cellToLatLng(h);
                touchedParents.add(cellToParent(h, COARSE_RES));
                touchedTiles.add(fineTile(lat, lng));
              }
              const maskList = log.dirs ? (JSON.parse(log.dirs) as number[]) : [];
              const pairs = JSON.stringify(cellList.map((h, i) => ({ h, m: maskList[i] ?? 0 })));
              const dec = '?1 * pow(1 - ?2, max(0, ?3 - ?4) / 3600000.0)';
              await env.DB.prepare(
                `UPDATE pheromone_cells
                 SET weight = max(0, weight - ${dec}),
                     ${eachDir((c, k) => `${c} = max(0, ${c} - ${dec} * ((x.m >> ${k}) & 1))`)},
                     reports_count = reports_count - 1
                 FROM (SELECT json_extract(value, '$.h') AS h, json_extract(value, '$.m') AS m FROM json_each(?5)) AS x
                 WHERE pheromone_cells.h3 = x.h`
              )
                .bind(log.quality, evaporationRate(env), now, log.created_at, pairs)
                .run();
              await env.DB.prepare('DELETE FROM deposit_log WHERE id = ?').bind(log.id).run();
              reverted++;
            }
          }
          // Esagoni della vista da lontano toccati: si ricalcolano dalle celle fini rimaste
          if (touchedParents.size > 0) {
            const parents = JSON.stringify([...touchedParents]);
            await env.DB.prepare('DELETE FROM pheromone_coarse WHERE h3 IN (SELECT value FROM json_each(?))')
              .bind(parents)
              .run();
            await env.DB.prepare(
              `INSERT INTO pheromone_coarse (h3, weight, reports_count, updated_at, lat, lng, tile)
               SELECT parent_h3, sum(weight), sum(reports_count), max(updated_at), avg(lat), avg(lng),
                      CAST((avg(lat) + 90) * 10 AS INTEGER) * 10000 + CAST((avg(lng) + 180) * 10 AS INTEGER)
               FROM pheromone_cells
               WHERE res = ? AND tile IN (SELECT value FROM json_each(?)) AND parent_h3 IN (SELECT value FROM json_each(?))
               GROUP BY parent_h3`
            )
              .bind(FINE_RES, JSON.stringify([...touchedTiles]), parents)
              .run();
          }
          const left = await env.DB.prepare('SELECT count(*) AS n FROM deposit_log WHERE public_key_hash = ?')
            .bind(hash)
            .first<{ n: number }>();
          return json({ banned: true, revertedUploads: reverted, uploadsLeft: left?.n ?? 0 }, env);
        }

        if (path === '/api/admin/unban' && request.method === 'POST') {
          await env.DB.prepare('UPDATE anon_identities SET banned_at = NULL WHERE public_key_hash = ?').bind(hash).run();
          return json({ banned: false }, env);
        }

        // Cambia uno pseudonimo offensivo
        if (path === '/api/admin/alias' && request.method === 'POST') {
          const alias = String(body.alias ?? '').trim();
          if (!ALIAS_RE.test(alias)) return json({ error: 'Pseudonimo non valido' }, env, 400);
          await env.DB.prepare('UPDATE anon_identities SET alias = ? WHERE public_key_hash = ?').bind(alias, hash).run();
          return json({ alias }, env);
        }

        // Elimina una segnalazione (POI)
        if (path === '/api/admin/poi' && request.method === 'DELETE') {
          const id = url.searchParams.get('id') || '';
          if (!UUID_RE.test(id)) return json({ error: 'id non valido' }, env, 400);
          await env.DB.prepare('DELETE FROM poi_votes WHERE poi_id = ?').bind(id).run();
          await env.DB.prepare('DELETE FROM pois WHERE id = ?').bind(id).run();
          return json({ deleted: id }, env);
        }

        return json({ error: 'Endpoint non trovato' }, env, 404);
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
