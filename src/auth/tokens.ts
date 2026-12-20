/** Compact HS256 JWTs. The SDK treats the access token as opaque and sends it as a Bearer header (R4). */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface TokenClaims {
  sub: string;
  app: string;
  ver: number;
  iat: number;
  exp: number;
  typ: 'access';
}

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
const HEADER = b64({ alg: 'HS256', typ: 'JWT' });

export function signToken(secret: string, claims: Omit<TokenClaims, 'iat' | 'exp' | 'typ'>, ttlSeconds: number, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const body = b64({ ...claims, iat, exp: iat + ttlSeconds, typ: 'access' });
  const sig = createHmac('sha256', secret).update(`${HEADER}.${body}`).digest('base64url');
  return `${HEADER}.${body}.${sig}`;
}

export function verifyToken(secret: string, token: string, now = Date.now()): TokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const got = Buffer.from(parts[2]!, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as TokenClaims;
    if (c.typ !== 'access' || typeof c.sub !== 'string' || typeof c.exp !== 'number') return null;
    if (c.exp * 1000 <= now) return null;
    return c;
  } catch {
    return null;
  }
}
