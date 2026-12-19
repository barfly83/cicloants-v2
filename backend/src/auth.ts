const EC_PARAMS = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const VERIFY_PARAMS = { name: 'ECDSA', hash: { name: 'SHA-256' } } as const;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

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

export async function canonicalPublicKeyHash(jwk: JsonWebKey): Promise<string> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new Error('Chiave pubblica ECDSA P-256 non valida');
  }
  const canonical = JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function verifyNonceSignature(
  publicKeyJwk: JsonWebKey,
  nonce: string,
  signatureB64Url: string
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: publicKeyJwk.x, y: publicKeyJwk.y },
      EC_PARAMS,
      false,
      ['verify']
    );
    return await crypto.subtle.verify(
      VERIFY_PARAMS,
      key,
      base64UrlToBytes(signatureB64Url),
      new TextEncoder().encode(nonce)
    );
  } catch {
    return false;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function signSessionToken(
  publicKeyHash: string,
  alias: string,
  secret: string
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ sub: publicKeyHash, alias, exp: expiresAt }))
  );
  const input = `${header}.${payload}`;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return {
    token: `${input}.${bytesToBase64Url(new Uint8Array(sig))}`,
    expiresAt,
  };
}

export async function verifySessionToken(
  authHeader: string | null,
  secret: string
): Promise<{ sub: string; alias: string } | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [header, payload, sig] = parts;
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    base64UrlToBytes(sig),
    new TextEncoder().encode(`${header}.${payload}`)
  );
  if (!valid) return null;

  try {
    const data = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))) as {
      sub: string;
      alias: string;
      exp: number;
    };
    if (!data.sub || !data.exp || Date.now() > data.exp) return null;
    return { sub: data.sub, alias: data.alias || 'Formica' };
  } catch {
    return null;
  }
}

export function generateNonce(): string {
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}
