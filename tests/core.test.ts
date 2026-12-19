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
import { parseGpxTrack, routeToGpx } from '../apps/web/src/core/gpx';
import { decayedWeight, rankRoutes } from '../apps/web/src/core/pheromones';
import { PHEROMONE_H3_RES, trackToAnonymizedCells, trimTrackEndpoints } from '../apps/web/src/core/privacy';
import type { PheromoneCell, PlannedRoute } from '../apps/web/src/core/types';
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
  assert.ok(decayed < 10 && decayed > 8.5);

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
