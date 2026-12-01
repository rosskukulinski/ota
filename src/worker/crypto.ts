export interface Env {
  APP_BUILDS: R2Bucket;
  OTA_PUBLISH_TOKEN?: string;
  OTA_PASSWORD?: string;
  OTA_SIGNING_SECRET?: string;
  PUBLIC_ORIGIN?: string;
  KEEP_BUILDS?: string;
  SITE_TITLE?: string;
}

export const MANIFEST_LINK_SECONDS = 60 * 60; // 1 hour
export const IPA_LINK_SECONDS = 10 * 60; // 10 minutes
export const ICON_LINK_SECONDS = 60 * 60; // 1 hour
export const SESSION_SECONDS = 7 * 24 * 60 * 60; // 7 days

const encoder = new TextEncoder();

export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function signingKey(env: Env): Promise<CryptoKey> {
  const material = JSON.stringify([
    'ota-worker-v1',
    env.OTA_SIGNING_SECRET ?? '',
    env.OTA_PUBLISH_TOKEN ?? '',
    env.OTA_PASSWORD ?? '',
  ]);
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(material),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const padded = str.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function signMessage(env: Env, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await signingKey(env), encoder.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyMessage(env: Env, payload: string, signature: string): Promise<boolean> {
  if (!/^[\w-]{43}$/.test(signature)) return false;
  try {
    const bytes = fromBase64Url(signature);
    return await crypto.subtle.verify('HMAC', await signingKey(env), bytes, encoder.encode(payload));
  } catch {
    return false;
  }
}

export async function signedLink(
  env: Env,
  origin: string,
  path: string,
  seconds: number,
  now: number,
): Promise<string> {
  const expires = Math.floor(now / 1000) + seconds;
  const sig = await signMessage(env, `${path}\n${expires}`);
  return `${origin}${path}?expires=${expires}&signature=${sig}`;
}

export async function linkValid(
  env: Env,
  url: URL,
  now: number,
  maxWindowSeconds = MANIFEST_LINK_SECONDS,
): Promise<boolean> {
  const expires = url.searchParams.get('expires') ?? '';
  const sig = url.searchParams.get('signature') ?? '';
  if (!/^\d{1,12}$/.test(expires)) return false;
  const seconds = Math.floor(now / 1000);
  const exp = Number(expires);
  if (exp <= seconds || exp > seconds + maxWindowSeconds) return false;
  return verifyMessage(env, `${url.pathname}\n${expires}`, sig);
}

export async function hasValidSession(env: Env, request: Request, now: number): Promise<boolean> {
  if (!env.OTA_PASSWORD) return true;
  const cookieHeader = request.headers.get('Cookie') ?? '';
  const match = /(?:^|;\s*)ota_session=([^;]+)/.exec(cookieHeader);
  if (!match) return false;
  const parts = match[1].split('.');
  if (parts.length !== 2) return false;
  const [expiresStr, sig] = parts;
  if (!/^\d{1,12}$/.test(expiresStr)) return false;
  if (Number(expiresStr) <= Math.floor(now / 1000)) return false;
  return verifyMessage(env, `session\n${expiresStr}`, sig);
}

export async function makeSessionCookie(env: Env, now: number, secure: boolean): Promise<string> {
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  const sig = await signMessage(env, `session\n${expires}`);
  const secureFlag = secure ? '; Secure' : '';
  return `ota_session=${expires}.${sig}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
}

export function clearSessionCookie(secure: boolean): string {
  const secureFlag = secure ? '; Secure' : '';
  return `ota_session=; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=0`;
}

export async function hasValidPublishToken(env: Env, request: Request): Promise<'ok' | 'unconfigured' | 'unauthorized'> {
  if (!env.OTA_PUBLISH_TOKEN || env.OTA_PUBLISH_TOKEN.trim().length === 0) {
    return 'unconfigured';
  }
  const auth = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return 'unauthorized';
  const valid = await timingSafeEqualString(match[1].trim(), env.OTA_PUBLISH_TOKEN);
  return valid ? 'ok' : 'unauthorized';
}

export function generateBuildId(now = Date.now()): string {
  const d = new Date(now);
  const pad = (v: number) => String(v).padStart(2, '0');
  const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const suffix = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${date}T${time}Z-${suffix}`;
}
