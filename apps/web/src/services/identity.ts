import type { AnonIdentity } from '../core/types';
import { localStore } from '../storage/db';

const EC_PARAMS: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_PARAMS: EcdsaParams = { name: 'ECDSA', hash: { name: 'SHA-256' } };

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomAlias(): string {
  const num = 1000 + Math.floor(Math.random() * 9000);
  return `Formica-${num}`;
}

export async function generateIdentity(alias?: string): Promise<AnonIdentity> {
  const pair = await crypto.subtle.generateKey(EC_PARAMS, true, ['sign', 'verify']);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const canonicalPub = JSON.stringify({
    kty: publicKeyJwk.kty,
    crv: publicKeyJwk.crv,
    x: publicKeyJwk.x,
    y: publicKeyJwk.y,
  });
  const publicKeyHash = await sha256Hex(canonicalPub);
  const identity: AnonIdentity = {
    id: publicKeyHash.slice(0, 16),
    alias: (alias || randomAlias()).trim().slice(0, 24),
    publicKeyHash,
    publicKeyJwk,
    privateKeyJwk,
    createdAt: Date.now(),
  };
  await localStore.saveIdentity(identity);
  return identity;
}

export async function loadOrCreateIdentity(): Promise<AnonIdentity> {
  const existing = await localStore.getIdentity();
  if (existing) return existing;
  return generateIdentity();
}

export async function signNonce(identity: AnonIdentity, nonce: string): Promise<string> {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    identity.privateKeyJwk,
    EC_PARAMS,
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    SIGN_PARAMS,
    privateKey,
    new TextEncoder().encode(nonce)
  );
  return bytesToBase64Url(new Uint8Array(sig));
}

export function exportRecoveryCode(identity: AnonIdentity): string {
  // Compatto (sta in un QR leggibile da schermo): la chiave pubblica si ricava dalla privata (x, y).
  const k = identity.privateKeyJwk;
  const payload = JSON.stringify({
    v: 2,
    alias: identity.alias,
    priv: { kty: k.kty, crv: k.crv, x: k.x, y: k.y, d: k.d },
    createdAt: identity.createdAt,
  });
  return `CA2-${bytesToBase64Url(new TextEncoder().encode(payload))}`;
}

export async function importRecoveryCode(code: string): Promise<AnonIdentity> {
  const clean = code.trim();
  if (!clean.startsWith('CA2-')) {
    throw new Error('Codice non valido: deve iniziare con CA2-');
  }
  const json = new TextDecoder().decode(base64UrlToBytes(clean.slice(4)));
  const parsed = JSON.parse(json) as {
    v: number;
    alias: string;
    pub?: JsonWebKey;
    priv: JsonWebKey;
    createdAt?: number;
  };
  if (!parsed.pub && parsed.priv) {
    parsed.pub = { kty: parsed.priv.kty, crv: parsed.priv.crv, x: parsed.priv.x, y: parsed.priv.y };
  }
  if (parsed.v !== 2 || !parsed.pub?.x || !parsed.priv?.d) {
    throw new Error('Codice di recupero incompleto o danneggiato');
  }
  // Verifica che la chiave privata sia importabile
  await crypto.subtle.importKey('jwk', parsed.priv, EC_PARAMS, false, ['sign']);

  const canonicalPub = JSON.stringify({
    kty: parsed.pub.kty,
    crv: parsed.pub.crv,
    x: parsed.pub.x,
    y: parsed.pub.y,
  });
  const publicKeyHash = await sha256Hex(canonicalPub);
  const identity: AnonIdentity = {
    id: publicKeyHash.slice(0, 16),
    alias: (parsed.alias || randomAlias()).slice(0, 24),
    publicKeyHash,
    publicKeyJwk: parsed.pub,
    privateKeyJwk: parsed.priv,
    createdAt: parsed.createdAt || Date.now(),
  };
  await localStore.saveIdentity(identity);
  return identity;
}

/** Vero se il codice di recupero contiene la stessa chiave di `identity` (alias a parte). */
export function recoveryCodeMatches(code: string, identity: AnonIdentity): boolean {
  try {
    const clean = code.trim();
    if (!clean.startsWith('CA2-')) return false;
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(clean.slice(4)))) as { priv?: JsonWebKey };
    return !!parsed.priv?.d && parsed.priv.d === identity.privateKeyJwk.d;
  } catch {
    return false;
  }
}

/** Pseudonimo scritto nel codice (per chiedere conferma prima di adottarlo). */
export function recoveryCodeAlias(code: string): string {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(code.trim().slice(4)))) as { alias?: string };
    return String(parsed.alias || 'Formica');
  } catch {
    return 'Formica';
  }
}
