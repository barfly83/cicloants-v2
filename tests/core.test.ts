import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

// Node 18 compatibility: Cloudflare Workers & modern browsers expose globalThis.crypto natively
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
import {
  angleDeltaDeg,
  bearingDeg,
  encodePlusCode,
  formatDistance,
  formatDuration,
  haversineM,
  lerpAngleDeg,
  snapToPolyline,
} from '../apps/web/src/core/geo';
import { cellToLatLng, gridDisk, getResolution } from 'h3-js';
import { countComponents, isPlausibleTrack } from '../backend/src/abuse';
import { parseGpxTrack, parseGpxTrackPoints, routeToGpx, trackToGpx } from '../apps/web/src/core/gpx';
import {
  EVAPORATION_ENABLED,
  aggregateCells,
  decayedWeight,
  intensityReference,
  displayIntensity,
  passesEstimate,
  normalizeIntensity,
  rankRoutes,
} from '../apps/web/src/core/pheromones';
import {
  PHEROMONE_COARSE_RES,
  PHEROMONE_H3_RES,
  trackToAnonymizedCells,
  trimSegmentsEndpoints,
  trimTrackEndpoints,
} from '../apps/web/src/core/privacy';
import { cleanTrack, densify, trackStats } from '../apps/web/src/core/track';
import type { PheromoneCell, PlannedRoute, TrackPoint } from '../apps/web/src/core/types';
import { renderMarkdown } from '../apps/web/src/ui/markdown';
import {
  canonicalPublicKeyHash,
  generateNonce,
  signSessionToken,
  verifyNonceSignature,
  verifySessionToken,
} from '../backend/src/auth';

test('haversineM computes realistic Rome distance (Colosseo -> Piazza Venezia)', () => {
  const colosseo = { lat: 41.8902, lng: 12.4922 };
  const pVenezia = { lat: 41.8954, lng: 12.4828 };
  const d = haversineM(colosseo, pVenezia);
  assert.ok(d > 900 && d < 1050, `Expected ~970m, got ${d}`);
});

test('bearingDeg and lerpAngleDeg wrap cleanly around 360°', () => {
  const b = bearingDeg({ lat: 41.89, lng: 12.48 }, { lat: 41.90, lng: 12.48 });
  assert.ok(Math.abs(b - 0) < 1 || Math.abs(b - 360) < 1, `Expected North (~0°), got ${b}`);
  assert.equal(angleDeltaDeg(350, 10), 20);
  assert.equal(angleDeltaDeg(10, 350), -20);
  const mid = lerpAngleDeg(350, 10, 0.5);
  assert.ok(Math.abs(mid - 0) < 0.001 || Math.abs(mid - 360) < 0.001);
});

test('snapToPolyline projects onto the closest segment', () => {
  const line = [
    { lat: 41.890, lng: 12.480 },
    { lat: 41.890, lng: 12.490 },
  ];
  const off = { lat: 41.8902, lng: 12.485 };
  const snapped = snapToPolyline(off, line);
  assert.equal(snapped.index, 0);
  assert.ok(Math.abs(snapped.snapped.lng - 12.485) < 0.0002);
  assert.ok(snapped.distanceM > 15 && snapped.distanceM < 30);
});

test('encodePlusCode produces valid 10-char Open Location Code for Colosseo', () => {
  const code = encodePlusCode(41.8902, 12.4922);
  assert.match(code, /^[23456789CFGHJMPQRVWX]{8}\+[23456789CFGHJMPQRVWX]{2}$/);
  assert.equal(code, '8FHJVFRR+3V');
});

test('formatDistance and formatDuration format cleanly', () => {
  assert.equal(formatDistance(123), '120 m');
  assert.equal(formatDistance(1460), '1.5 km');
  assert.equal(formatDistance(12400), '12 km');
  assert.equal(formatDuration(300), '5 min');
  assert.equal(formatDuration(3900), '1h 05m');
});

test('trimTrackEndpoints removes start and end privacy zones', () => {
  // 11 points spaced ~100m apart along lat (~1 km total)
  const pts = Array.from({ length: 11 }, (_, i) => ({
    lat: 41.89 + i * 0.0009,
    lng: 12.48,
  }));
  const trimmed = trimTrackEndpoints(pts, 300);
  assert.ok(trimmed.length > 0 && trimmed.length < pts.length);
  assert.ok(trimmed[0].lat > pts[0].lat);
  assert.ok(trimmed[trimmed.length - 1].lat < pts[pts.length - 1].lat);

  // Too-short track produces empty array (never leaks home)
  const shortTrack = pts.slice(0, 4);
  assert.deepEqual(trimTrackEndpoints(shortTrack, 300), []);
});

test('trackToAnonymizedCells returns unique sorted H3 cells', () => {
  const pts = Array.from({ length: 15 }, (_, i) => ({
    lat: 41.89 + i * 0.0009,
    lng: 12.48,
  }));
  const cells = trackToAnonymizedCells(pts, 300, PHEROMONE_H3_RES);
  assert.ok(cells.length > 0);
  const unique = new Set(cells);
  assert.equal(unique.size, cells.length);
  const sorted = [...cells].sort();
  assert.deepEqual(cells, sorted);
  for (const c of cells) assert.match(c, /^[0-9a-f]{15}$/);
});

test('decayedWeight decreases over time and rankRoutes respects alpha', () => {
  const now = Date.now();
  const cell: PheromoneCell = {
    h3: '8a1e80482447fff',
    weight: 10,
    reportsCount: 5,
    updatedAt: now - 100 * 3_600_000,
  };
  const decayed = decayedWeight(cell, now);
  if (EVAPORATION_ENABLED) {
    assert.ok(decayed < 10 && decayed > 8.5);
  } else {
    // Fase di costruzione mappa: evaporazione spenta, il peso resta intatto
    assert.equal(decayed, 10);
  }

  const hotCoords = [
    { lat: 41.890, lng: 12.490 },
    { lat: 41.891, lng: 12.490 },
  ];
  const coldCoords = [
    { lat: 41.950, lng: 12.550 },
    { lat: 41.951, lng: 12.550 },
  ];
  const hotCells = trackToAnonymizedCells(hotCoords, 0).map((h3) => ({
    h3,
    weight: 20,
    reportsCount: 10,
    updatedAt: now,
  }));

  const makeRoute = (id: string, distanceM: number, coordinates: typeof hotCoords): PlannedRoute => ({
    id,
    label: id,
    source: 'brouter',
    coordinates,
    distanceM,
    durationSec: distanceM / 4,
    elevationGainM: 0,
    pheromoneScore: 0,
    combinedScore: 0,
    steps: [],
  });

  const routes = [
    makeRoute('short-cold', 1000, coldCoords),
    makeRoute('longer-hot', 1300, hotCoords),
  ];

  // alpha = 0 -> shortest wins
  const byDist = rankRoutes(routes, hotCells, 0);
  assert.equal(byDist[0].id, 'short-cold');

  // alpha = 1 -> hottest pheromone route wins
  const byPhero = rankRoutes(routes, hotCells, 1);
  assert.equal(byPhero[0].id, 'longer-hot');
});

test('backend ECDSA P-256 challenge/verify and JWT session roundtrip', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const pubHash = await canonicalPublicKeyHash(pubJwk);
  assert.match(pubHash, /^[0-9a-f]{64}$/);

  const nonce = generateNonce();
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    pair.privateKey,
    new TextEncoder().encode(nonce)
  );
  const sigB64Url = Buffer.from(sigBuf).toString('base64url');

  assert.equal(await verifyNonceSignature(pubJwk, nonce, sigB64Url), true);
  assert.equal(await verifyNonceSignature(pubJwk, `${nonce}x`, sigB64Url), false);

  const secret = 'test-secret-key-at-least-32-chars-long';
  const session = await signSessionToken(pubHash, 'Formica-1234', secret);
  const verified = await verifySessionToken(`Bearer ${session.token}`, secret);
  assert.deepEqual(verified, { sub: pubHash, alias: 'Formica-1234' });
  assert.equal(await verifySessionToken(`Bearer ${session.token}`, 'wrong-secret'), null);
});

test('GPX export and parse roundtrip preserves coordinates and handles attributes', () => {
  const sampleRoute: PlannedRoute = {
    id: 'test-1',
    label: 'Giro & Test <Roma>',
    source: 'brouter',
    coordinates: [
      { lat: 41.8902, lng: 12.4922 },
      { lat: 41.8935, lng: 12.4848 },
      { lat: 41.8954, lng: 12.4828 },
    ],
    distanceM: 1200,
    durationSec: 300,
    elevationGainM: 10,
    pheromoneScore: 0.5,
    combinedScore: 0.7,
    steps: [],
  };

  const xml = routeToGpx(sampleRoute);
  assert.ok(xml.includes('Giro &amp; Test &lt;Roma&gt;'));
  const parsed = parseGpxTrack(xml);
  assert.equal(parsed.length, 3);
  assert.ok(Math.abs(parsed[0].lat - 41.8902) < 1e-6);
  assert.ok(Math.abs(parsed[2].lng - 12.4828) < 1e-6);

  // Also parse rtept with reversed lon/lat order and single quotes
  const alt = `<gpx><rte><rtept lon='12.47' lat='41.88'/></rte></gpx>`;
  assert.deepEqual(parseGpxTrack(alt), [{ lat: 41.88, lng: 12.47 }]);
});

/** Traccia sintetica: `n` punti verso nord-est ogni `stepM` metri, un fix al secondo. */
function synthTrack(n: number, stepM = 5, t0 = 1_700_000_000_000): TrackPoint[] {
  return Array.from({ length: n }, (_, i) => ({
    lat: 41.89 + (i * stepM * 0.8) / 111_320,
    lng: 12.48 + (i * stepM * 0.6) / (111_320 * Math.cos((41.89 * Math.PI) / 180)),
    ts: t0 + i * 1000,
    accuracyM: 6,
  }));
}

test('cleanTrack drops inaccurate fixes, GPS jumps and splits on pauses', () => {
  const pts = synthTrack(40);
  pts[10] = { ...pts[10], accuracyM: 80 };                       // fix impreciso
  pts[20] = { ...pts[20], lat: pts[20].lat + 0.01 };             // salto di ~1 km in 1 s
  pts[30] = { ...pts[30], segmentStart: true };                  // ripresa dopo pausa
  const segs = cleanTrack(pts);
  assert.equal(segs.length, 2);
  const total = segs.reduce((n, s) => n + s.length, 0);
  assert.equal(total, 38);

  // In auto (sempre > 60 km/h) dopo 3 fix "impossibili" si riparte da un tratto nuovo, senza unirli
  const car = synthTrack(10, 25); // 25 m/s = 90 km/h
  const carSegs = cleanTrack(car);
  for (const seg of carSegs) assert.ok(seg.length <= 2);
});

test('trackStats measures distance and moving time on the cleaned track', () => {
  const pts = synthTrack(101, 5); // 500 m in 100 s = 18 km/h
  const st = trackStats(pts);
  assert.ok(Math.abs(st.distanceM - 500) < 5, `distanza ${st.distanceM}`);
  assert.equal(st.movingTimeSec, 100);
  assert.ok(Math.abs(st.avgSpeedKmh - 18) < 0.5);
});

test('trimSegmentsEndpoints trims along the whole ride across pauses', () => {
  const a = synthTrack(61, 5).map(({ lat, lng }) => ({ lat, lng }));                 // 300 m
  const b = synthTrack(121, 5, 1_700_000_100_000).slice(61).map(({ lat, lng }) => ({ lat, lng })); // 300 m dopo
  // Il primo tratto (300 m) sparisce tutto, il secondo perde gli ultimi 100 m
  const out = trimSegmentsEndpoints([a, b], 100);
  assert.equal(out.length, 2);
  const out2 = trimSegmentsEndpoints([a, b], 300);
  assert.equal(out2.length, 0); // 600 m totali - 300 - 300 = nulla
});

test('trackToAnonymizedCells at res 12 leaves no gaps between consecutive cells', () => {
  const pts = [
    { lat: 41.8900, lng: 12.4800 },
    { lat: 41.8990, lng: 12.4950 }, // ~1.6 km con soli 2 punti: va infittita
  ];
  const cells = trackToAnonymizedCells(pts, 0);
  assert.ok(cells.length > 60, `celle ${cells.length}`);
  for (const c of cells) assert.equal(getResolution(c), PHEROMONE_H3_RES);
  // ogni cella deve avere almeno una vicina nell'insieme (nastro continuo)
  const set = new Set(cells);
  for (const c of cells) {
    assert.ok(gridDisk(c, 1).some((n) => n !== c && set.has(n)), 'cella isolata');
  }
  assert.ok(densify(pts, 4).length >= 399); // ~1.6 km ogni 4 m
});

test('intensity scale is logarithmic and relative to the visible cells', () => {
  assert.equal(intensityReference([1, 1, 1]), 8); // minimo 8 passaggi
  const ref = intensityReference(Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal(ref, 96);
  assert.equal(normalizeIntensity(0, 8), 0);
  assert.equal(normalizeIntensity(8, 8), 1);
  assert.equal(normalizeIntensity(500, 8), 1);
  const one = normalizeIntensity(1, 8);
  assert.ok(one > 0.25 && one < 0.4, `1 passaggio = ${one}`);
});

test('map colours: one pass is blue, also in the coarse hexagons', () => {
  // un passaggio solo attraversa ~7 celle da 10 m dentro un esagono di res 10
  assert.ok(Math.abs(passesEstimate(7, PHEROMONE_COARSE_RES) - 1) < 1e-9);
  assert.equal(passesEstimate(3, PHEROMONE_H3_RES), 3);
  assert.equal(displayIntensity(1, 8), 0);
  assert.ok(displayIntensity(passesEstimate(10, PHEROMONE_COARSE_RES), 8) < 0.2); // resta azzurro
  assert.equal(displayIntensity(8, 8), 1);
  assert.ok(displayIntensity(2, 8) > 0.3);
});

test('aggregateCells sums fine cells into coarse parents', () => {
  const cells = trackToAnonymizedCells([{ lat: 41.89, lng: 12.48 }, { lat: 41.892, lng: 12.48 }], 0);
  const fine: PheromoneCell[] = cells.map((h3) => ({ h3, weight: 2, reportsCount: 1, updatedAt: 1 }));
  const coarse = aggregateCells(fine, PHEROMONE_COARSE_RES);
  assert.ok(coarse.length >= 1 && coarse.length < fine.length);
  assert.equal(coarse.reduce((n, c) => n + c.weight, 0), fine.length * 2);
  for (const c of coarse) assert.equal(getResolution(c.h3), PHEROMONE_COARSE_RES);
});

test('trackToGpx and parseGpxTrackPoints roundtrip times and segments', () => {
  const pts = synthTrack(6, 10);
  pts[3] = { ...pts[3], segmentStart: true };
  const xml = trackToGpx('Uscita <test>', pts);
  assert.ok(xml.includes('Uscita &lt;test&gt;'));
  assert.equal((xml.match(/<trkseg>/g) || []).length, 2);
  const back = parseGpxTrackPoints(xml);
  assert.equal(back.length, 6);
  assert.equal(back[0].ts, pts[0].ts);
  assert.equal(back[3].segmentStart, true);

  // Senza orari: stimati a ~15 km/h, crescenti
  const noTime = parseGpxTrackPoints('<gpx><trkpt lat="41.89" lon="12.48"/><trkpt lat="41.891" lon="12.48"/></gpx>');
  assert.equal(noTime.length, 2);
  assert.ok(noTime[1].ts > noTime[0].ts);
  assert.equal(cleanTrack(noTime).length, 1);
});

test('renderMarkdown renders the theory doc without letting HTML through', () => {
  const html = renderMarkdown('# Titolo\n\nTesto **forte** e `codice` <script>x</script>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- uno\n- due\n\n[link](javascript:alert(1))');
  assert.ok(html.includes('<h2>Titolo</h2>'));
  assert.ok(html.includes('<strong>forte</strong>'));
  assert.ok(html.includes('<code>codice</code>'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<td>2</td>'));
  assert.ok(html.includes('<li>due</li>'));
  assert.ok(!html.includes('javascript:'));
});

// ── Profilo su più dispositivi e backup ──
import { exportRecoveryCode, recoveryCodeAlias, recoveryCodeMatches } from '../apps/web/src/services/identity';
import { buildBackup, parseBackup, ridesToMerge } from '../apps/web/src/services/transfer';

test('codice profilo compatto: riconosce la stessa chiave e porta lo pseudonimo', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const identity = { id: 'x', alias: 'barfly', publicKeyHash: 'h', publicKeyJwk: pub, privateKeyJwk: priv, createdAt: 1 };
  const code = exportRecoveryCode(identity);
  assert.ok(code.startsWith('CA2-'));
  assert.ok(code.length < 400, `codice troppo lungo per un QR comodo: ${code.length}`);
  assert.equal(recoveryCodeAlias(code), 'barfly');
  assert.equal(recoveryCodeMatches(code, identity), true);
  const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const otherPriv = await crypto.subtle.exportKey('jwk', other.privateKey);
  assert.equal(recoveryCodeMatches(code, { ...identity, privateKeyJwk: otherPriv }), false);
});

test('backup: le uscite già presenti si saltano, quelle in coda tornano da decidere', () => {
  const base = { startedAt: 1, endedAt: 2, points: [], distanceM: 1000, movingTimeSec: 60, quality: 1 as const, source: 'gps' as const };
  const rides = [
    { ...base, id: 'a', status: 'deposited' as const },
    { ...base, id: 'b', status: 'pending' as const, pendingCells: ['8c1e8050c008dff'] },
    { ...base, id: 'c', status: 'private' as const },
  ];
  const file = JSON.stringify(buildBackup('CA2-x', 'barfly', {} as never, rides, []));
  const parsed = parseBackup(file);
  const merged = ridesToMerge(parsed.rides, new Set(['c']));
  assert.deepEqual(merged.map((r) => r.id), ['a', 'b']);
  assert.equal(merged[1].status, 'review');
  assert.equal(merged[1].pendingCells, undefined);
  assert.throws(() => parseBackup('{"kind":"altro"}'));
  assert.throws(() => parseBackup('non json'));
});

// ── Scia della colonia ──
import { colonyPlan } from '../apps/web/src/core/corridor';
import { latLngToCell as llToCell } from 'h3-js';

test('scia della colonia: segue una scia parallela invece della linea diretta', () => {
  const from = { lat: 41.89, lng: 12.48 };
  const to = { lat: 41.89, lng: 12.50 }; // ~1.66 km a est
  const trailLat = 41.8915; // ~170 m a nord
  const cells = new Map<string, { h3: string; weight: number; reportsCount: number; updatedAt: number }>();
  for (let lng = 12.4825; lng <= 12.4975; lng += 0.00004) {
    const h3 = llToCell(trailLat, lng, 12);
    cells.set(h3, { h3, weight: 20, reportsCount: 10, updatedAt: Date.now() });
  }
  const legs = colonyPlan(from, to, [...cells.values()]);
  const trail = legs.filter((l) => l.kind === 'trail');
  assert.equal(trail.length, 1);
  const pts = trail[0].kind === 'trail' ? trail[0].points : [];
  assert.ok(pts.length > 20, `pochi punti: ${pts.length}`);
  for (const p of pts) assert.ok(Math.abs(p.lat - trailLat) < 0.0002, `fuori scia: ${p.lat}`);
  assert.equal(legs[0].kind, 'road');
  assert.equal(legs[legs.length - 1].kind, 'road');
  assert.deepEqual(colonyPlan(from, to, []), []);
});

// ── Velocità senza dato GPS ──
import { estimateSpeedKmh } from '../apps/web/src/core/track';

test('velocità: fermi al chiuso con il GPS che salta → 0, non 234 km/h', () => {
  const t0 = 1_800_000_000_000;
  // salti di 25 m in 0.4 s con precisione 20 m (tipico al chiuso)
  const jitter = [0, 25, 5, 22, 3].map((dm, i) => ({ lat: 41.8650 + dm / 111_000, lng: 12.4890, ts: t0 + i * 400, accuracyM: 20 }));
  assert.equal(estimateSpeedKmh(jitter), 0);
  // fix scadenti (precisione 60 m) ignorati
  const bad = [0, 200].map((dm, i) => ({ lat: 41.865 + dm / 111_000, lng: 12.489, ts: t0 + i * 5000, accuracyM: 60 }));
  assert.equal(estimateSpeedKmh(bad), 0);
});

test('velocità: pedalata a ~20 km/h stimata correttamente', () => {
  const t0 = 1_800_000_000_000;
  const ride = Array.from({ length: 6 }, (_, i) => ({ lat: 41.865 + (i * 5.56) / 111_000, lng: 12.489, ts: t0 + i * 1000, accuracyM: 5 }));
  const v = estimateSpeedKmh(ride);
  assert.ok(v > 18 && v < 22, `stima ${v}`);
});

test('anti-abuso: una traccia vera è plausibile, uno spruzzo di celle no', () => {
  // Giro di 40 km con curve, spezzato in blocchi come fa l'app
  let x = 0, y = 0, h = 0, r = 42;
  const rnd = () => ((r = (r * 16807) % 2147483647), r / 2147483647);
  const pts: LatLng[] = [];
  for (let d = 0; d < 40_000; d += 5) {
    if (rnd() < 0.004) h += ((rnd() < 0.5 ? 1 : -1) * Math.PI) / 2;
    pts.push({ lat: 41.88 + y / 111320, lng: 12.49 + x / (111320 * 0.745) });
    x += 5 * Math.cos(h);
    y += 5 * Math.sin(h);
  }
  const cells = trackToAnonymizedCells(pts);
  for (let i = 0; i < cells.length; i += 800) {
    const chunk = cells.slice(i, i + 800).map((c) => {
      const [lat, lng] = cellToLatLng(c);
      return { lat, lng };
    });
    assert.ok(isPlausibleTrack(chunk), `blocco ${i / 800} rifiutato (${countComponents(chunk)} pezzi)`);
  }
  const spray = Array.from({ length: 800 }, () => ({ lat: 41.8 + rnd() * 0.15, lng: 12.4 + rnd() * 0.2 }));
  assert.equal(isPlausibleTrack(spray), false);
});

test('colonyPlan: la scia che gira attorno a una piazza resta una sola scia, senza tagli su strada', () => {
  // Scia ovest→est con un'ansa larga 400 m a nord (come attorno a un giardino)
  const pts: LatLng[] = [];
  const lat0 = 41.894, lng0 = 12.49, mLng = 111320 * Math.cos((lat0 * Math.PI) / 180);
  for (let x = 0; x <= 2400; x += 4) {
    const bump = x > 1000 && x < 1400 ? Math.sin(((x - 1000) / 400) * Math.PI) * 220 : 0;
    pts.push({ lat: lat0 + bump / 111320, lng: lng0 + x / mLng });
  }
  const now = Date.now();
  // L'ansa è pedalata meno del resto (come nei dati veri): i suoi esagoni grandi restano sotto
  // la soglia di "scia" e il corridoio la taglia; la scia fine invece è continua.
  const weightOf = new Map<string, number>();
  for (let i = 0; i < pts.length; i++) {
    const x = i * 4;
    const h = llToCell(pts[i].lat, pts[i].lng, 12);
    weightOf.set(h, Math.max(weightOf.get(h) ?? 0, x > 950 && x < 1450 ? 0.4 : 8));
  }
  const cells: PheromoneCell[] = [...weightOf].map(([h3, weight]) => ({ h3, weight, reportsCount: 1, updatedAt: now }));
  const legs = colonyPlan(pts[0], pts[pts.length - 1], cells, now);
  const trails = legs.filter((l) => l.kind === 'trail');
  assert.equal(trails.length, 1, `tratti: ${legs.map((l) => l.kind).join(',')}`);
});

import { plausibleRideSpeedKmh } from '../backend/src/stats';
test('classifica velocità: solo medie plausibili rispetto ai km delle celle', () => {
  // 12 km in 40 minuti, celle per 11.3 km (taglio di inizio e fine): 18 km/h
  assert.equal(plausibleRideSpeedKmh(11.3, 12_000, 2400), 18);
  // tempo inventato (12 km in 6 minuti = 120 km/h): scartata
  assert.equal(plausibleRideSpeedKmh(11.3, 12_000, 360), 0);
  // distanza dichiarata molto più lunga delle celle: scartata
  assert.equal(plausibleRideSpeedKmh(3, 30_000, 3600), 0);
  // uscita troppo breve per una media sensata
  assert.equal(plausibleRideSpeedKmh(0.8, 900, 200), 0);
});

import { smoothDisplayCells } from '../apps/web/src/core/pheromones';
test('disegno della scia: una strada dritta non fa più zigzag', () => {
  // Linea est-ovest di 600 m: i centri delle celle oscillano tra due file della griglia
  const seen = new Set<string>();
  const cells = [];
  for (let x = 0; x <= 600; x += 4) {
    const h3 = llToCell(41.865, 12.48 + x / (111320 * 0.745), 12);
    if (seen.has(h3)) continue;
    seen.add(h3);
    const [lat, lng] = cellToLatLng(h3);
    cells.push({ h3, lat, lng, intensity: seen.size % 2 ? 0.2 : 0.8 });
  }
  const spread = (arr: { lat: number }[]) => {
    const inner = arr.slice(3, -3).map((c) => c.lat * 111320);
    return Math.max(...inner) - Math.min(...inner);
  };
  const out = smoothDisplayCells(cells);
  assert.ok(spread(cells) > 4, `sfalsamento iniziale ${spread(cells).toFixed(1)} m`);
  assert.ok(spread(out) < 4, `sfalsamento dopo ${spread(out).toFixed(1)} m`);
  // colori: le intensità alternate 0.2/0.8 si avvicinano alla media
  const inner = out.slice(3, -3).map((c) => c.intensity);
  assert.ok(Math.max(...inner) - Math.min(...inner) < 0.25);
});

// ── Verso di percorrenza ──
import { directionFactor, dominantBearing, parseDirections } from '../apps/web/src/core/pheromones';
import { headingToBin, trackToDirectedCells } from '../apps/web/src/core/privacy';
import { directionText, readMasks } from '../backend/src/directions';
import { checkContact, contactIssue } from '../backend/src/contact';
import { OVERVIEW_RESOLUTIONS, buildOverview } from '../backend/src/overview';

test('verso: le celle di una traccia verso est hanno il settore est, al ritorno il settore ovest', () => {
  const east: { lat: number; lng: number }[] = [];
  for (let lng = 12.48; lng <= 12.50; lng += 0.0002) east.push({ lat: 41.89, lng });
  const out = trackToDirectedCells(east, 300);
  // Stesse celle di prima (privacy invariata): il verso si aggiunge, non cambia cosa si invia
  assert.deepEqual(out.cells, trackToAnonymizedCells(east, 300));
  assert.equal(out.dirs.length, out.cells.length);
  const eastBit = 1 << headingToBin(90);
  assert.ok(out.dirs.every((m) => m === eastBit), `maschere: ${[...new Set(out.dirs)]}`);
  const back = trackToDirectedCells(east.slice().reverse(), 300);
  assert.ok(back.dirs.every((m) => m === 1 << headingToBin(270)));
  // Andata e ritorno nella stessa uscita: entrambi i versi
  const both = trackToDirectedCells([...east, ...east.slice().reverse()], 300);
  const mid = both.dirs[both.cells.indexOf(llToCell(41.89, 12.49, 12))];
  assert.equal(mid, eastBit | (1 << headingToBin(270)));
});

test('verso: una cella pedalata solo verso est non vale verso ovest; verso sconosciuto vale ovunque', () => {
  const east = parseDirections('2:100');
  assert.equal(directionFactor(east, 90), 1);
  assert.equal(directionFactor(east, 270), 0);
  assert.equal(directionFactor(east, 45), 0.5);
  assert.equal(directionFactor(undefined, 270), 1);
  // Metà dei passaggi senza verso (vecchi): valgono in entrambi i versi
  assert.equal(directionFactor(parseDirections('2:50'), 270), 0.5);
  assert.equal(dominantBearing(east), 90);
  assert.equal(dominantBearing(parseDirections('2:50,6:50')), null);
  assert.equal(parseDirections(''), undefined);
  // Lato server: testo compatto e maschere dall'invio
  assert.equal(directionText(4, [0, 0, 3, 0, 0, 0, 1, 0]), '2:75,6:25');
  assert.equal(directionText(4, [0, 0, 0, 0, 0, 0, 0, 0]), '');
  const m = readMasks(['a', 'b', 'a'], [4, 999, 64]);
  assert.equal(m.get('a'), 68);
  assert.equal(m.get('b'), 0);
  assert.equal(readMasks(['a'], undefined).get('a'), 0);
});

test('verso: la scia della colonia non propone un contromano nel verso sbagliato', () => {
  const from = { lat: 41.89, lng: 12.48 };
  const to = { lat: 41.89, lng: 12.50 };
  const trailLat = 41.8915;
  const make = (dir: string) => {
    const cells = new Map<string, PheromoneCell>();
    for (let lng = 12.4825; lng <= 12.4975; lng += 0.00004) {
      const h3 = llToCell(trailLat, lng, 12);
      cells.set(h3, { h3, weight: 20, reportsCount: 10, updatedAt: Date.now(), dirs: parseDirections(dir) });
    }
    return [...cells.values()];
  };
  // Pedalata solo verso ovest (il ritorno): andando verso est non è una scia
  assert.deepEqual(colonyPlan(from, to, make('6:100')), []);
  // Ma lo è nel verso giusto
  assert.ok(colonyPlan(to, from, make('6:100')).some((l) => l.kind === 'trail'));
  // E verso est se è stata pedalata in quel verso
  assert.ok(colonyPlan(from, to, make('2:100')).some((l) => l.kind === 'trail'));
});

// ── Riquadri per leggere dal database solo la zona visibile ──
import { COARSE_TILE_PER_DEG, FINE_TILE_PER_DEG, coarseTile, fineTile, tilesInBBox } from '../backend/src/tiles';

test('riquadri: ogni cella dentro la zona cade in uno dei riquadri elencati', () => {
  const bbox = { s: 41.885, w: 12.495, n: 41.905, e: 12.531 };
  const fine = new Set(tilesInBBox(bbox, FINE_TILE_PER_DEG));
  const coarse = new Set(tilesInBBox(bbox, COARSE_TILE_PER_DEG));
  for (let lat = bbox.s; lat <= bbox.n; lat += 0.0013) {
    for (let lng = bbox.w; lng <= bbox.e; lng += 0.0017) {
      assert.ok(fine.has(fineTile(lat, lng)), `fine ${lat},${lng}`);
      assert.ok(coarse.has(coarseTile(lat, lng)), `coarse ${lat},${lng}`);
    }
  }
  assert.equal(fine.size, 2 * 3); // 0,02° × 0,036° → 2 righe × 3 colonne di riquadri
  // Stessa formula della migrazione SQL
  assert.equal(fineTile(41.89, 12.5), Math.floor(131.89 * 50) * 100000 + Math.floor(192.5 * 50));
  // Zona enorme: rifiutata invece di elencare migliaia di riquadri
  assert.equal(tilesInBBox({ s: 30, w: 0, n: 50, e: 20 }, FINE_TILE_PER_DEG), null);
});

// ── Avviso contromano ──
import { contraflowMeters } from '../apps/web/src/core/contraflow';

test('contromano: conta i metri contro il senso unico, non quelli nel verso giusto o di traverso', () => {
  // Senso unico verso est, lungo ~830 m
  const way = { pts: [{ lat: 41.89, lng: 12.49 }, { lat: 41.89, lng: 12.50 }] };
  const east = [{ lat: 41.89003, lng: 12.492 }, { lat: 41.89003, lng: 12.498 }]; // ~500 m, 3 m di lato
  const west = east.slice().reverse();
  assert.equal(contraflowMeters([east], [way]), 0);
  const m = contraflowMeters([west], [way]);
  assert.ok(m > 450 && m < 520, `metri: ${m}`);
  // Una via parallela a 40 m non conta
  const parallel = west.map((p) => ({ lat: p.lat + 0.00036, lng: p.lng }));
  assert.equal(contraflowMeters([parallel], [way]), 0);
  // Attraversare la strada non è contromano
  const across = [{ lat: 41.8895, lng: 12.495 }, { lat: 41.8905, lng: 12.495 }];
  assert.equal(contraflowMeters([across], [way]), 0);
});

test('contact form: spam traps, validation and safe issue text', () => {
  const ok = { topic: 'idea', message: 'Ciao @tuttɜ, idea per la #3 strada', name: 'Ann', reply: 'ann@example.org', elapsedMs: 9000 };
  assert.deepEqual(checkContact({ ...ok, website: 'http://spam' }), { ok: true, spam: true });
  assert.deepEqual(checkContact({ ...ok, elapsedMs: 500 }), { ok: true, spam: true });
  const short = checkContact({ ...ok, message: 'ciao' });
  assert.equal(short.ok, false);
  const good = checkContact({ ...ok, topic: 'boh' });
  assert.ok(good.ok && !good.spam);
  if (good.ok && !good.spam) {
    assert.equal(good.value.topic, 'altro');
    const issue = contactIssue(good.value);
    assert.ok(!/@tutt/.test(issue.body), 'le menzioni sono disinnescate');
    assert.ok(!/#3/.test(issue.body));
    assert.ok(issue.title.startsWith('[Altro] '));
    assert.ok(issue.body.includes('ann'));
  }
});

test('overview sums coarse cells into big hexagons (res 4–6)', () => {
  const a = llToCell(41.89, 12.49, PHEROMONE_COARSE_RES);
  const b = llToCell(41.891, 12.491, PHEROMONE_COARSE_RES);
  const far = llToCell(45.46, 9.19, PHEROMONE_COARSE_RES);
  const o = buildOverview([
    { h3: a, weight: 7 },
    { h3: b, weight: 3 },
    { h3: far, weight: 2 },
    { h3: 'nonvalida', weight: 5 },
  ]);
  for (const res of OVERVIEW_RESOLUTIONS) {
    const total = o[res].reduce((n, [, w]) => n + w, 0);
    assert.equal(total, 12);
    assert.ok(o[res].every(([h]) => h.length === 15));
  }
  assert.equal(o[4].length, 2); // Roma e Milano in due esagoni diversi
});
