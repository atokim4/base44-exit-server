/**
 * "Continue with Google" for auth.loginWithProvider('google'), which sends the browser to
 * `${appBaseUrl}/api/apps/auth/login?app_id=…&from_url=…` (R4).
 * Authorization-code flow with PKCE and nonce. The ID token comes straight from Google's
 * token endpoint over TLS, so per OpenID Connect Core 3.1.3.7 its issuer is trusted from
 * the TLS connection; we still check iss, aud, exp, nonce and email_verified.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Config } from '../config.ts';
import { badRequest, forbidden } from '../http/errors.ts';
import { allowedOrigin, allowedRedirect } from './pages.ts';
import type { Users } from './users.ts';

export interface GoogleSettings {
  clientId: string;
  clientSecret: string;
  authUrl?: string;
  tokenUrl?: string;
  /** Allowed hosted domain(s) (Google Workspace "hd" claim), optional. */
  hostedDomains?: string[];
}

const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const COOKIE = 'b44_oauth';

const b64 = (b: Buffer) => b.toString('base64url');

function sign(secret: string, payload: object): string {
  const body = b64(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64(createHmac('sha256', secret).update(body).digest())}`;
}

function unsign<T>(secret: string, raw: string | undefined): T | null {
  if (!raw) return null;
  const [body, mac] = raw.split('.');
  if (!body || !mac) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

interface Pending {
  state: string;
  nonce: string;
  verifier: string;
  from: string;
  popup: string | null;
  exp: number;
}

export function mountGoogle(app: Hono<any>, config: Config, users: Users, g: GoogleSettings): void {
  const redirectUri = `${config.serverUrl.replace(/\/$/, '')}/api/apps/auth/google/callback`;
  const secure = redirectUri.startsWith('https://');

  app.get('/api/apps/auth/login', (c) => {
    if (c.req.query('app_id') && c.req.query('app_id') !== config.appId) throw badRequest('Unknown app');
    const from = allowedRedirect(config, c.req.query('from_url'));
    const popup = allowedOrigin(config, c.req.query('popup_origin'));
    const p: Pending = {
      state: b64(randomBytes(24)),
      nonce: b64(randomBytes(24)),
      verifier: b64(randomBytes(32)),
      from,
      popup,
      exp: Date.now() + 10 * 60_000,
    };
    setCookie(c, COOKIE, sign(config.jwtSecret, p), { httpOnly: true, secure, sameSite: 'Lax', path: '/api/apps/auth', maxAge: 600 });
    const url = new URL(g.authUrl ?? 'https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: g.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state: p.state,
      nonce: p.nonce,
      code_challenge: b64(createHash('sha256').update(p.verifier).digest()),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return c.redirect(url.toString(), 302);
  });

  app.get('/api/apps/auth/google/callback', async (c: Context) => {
    const p = unsign<Pending>(config.jwtSecret, getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: '/api/apps/auth' });
    if (!p || p.exp < Date.now() || c.req.query('state') !== p.state) throw badRequest('Sign-in session expired, please try again');
    const code = c.req.query('code');
    if (!code) throw badRequest(c.req.query('error') ? `Google sign-in failed: ${c.req.query('error')}` : 'Missing code');
    const res = await fetch(g.tokenUrl ?? 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: g.clientId,
        client_secret: g.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: p.verifier,
      }),
    });
    if (!res.ok) throw badRequest('Google sign-in failed at the token step');
    const { id_token } = (await res.json()) as { id_token?: string };
    const claims = id_token ? JSON.parse(Buffer.from(id_token.split('.')[1] ?? '', 'base64url').toString('utf8')) : null;
    if (
      !claims ||
      !ISSUERS.has(claims.iss) ||
      claims.aud !== g.clientId ||
      typeof claims.exp !== 'number' ||
      claims.exp * 1000 < Date.now() ||
      claims.nonce !== p.nonce ||
      typeof claims.email !== 'string' ||
      (claims.email_verified !== true && claims.email_verified !== 'true')
    ) {
      throw forbidden('Google did not return a verified email');
    }
    if (g.hostedDomains?.length && !g.hostedDomains.includes(claims.hd)) throw forbidden('This Google account is not allowed');
    const user = await users.fromGoogle(claims.email.toLowerCase(), typeof claims.name === 'string' ? claims.name : null);
    const token = await users.issueToken(user);
    if (p.popup) {
      // iframe flow: the SDK's popup listener expects { access_token } from this window
      const nonce = b64(randomBytes(16));
      c.header('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'`);
      return c.html(
        `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">window.opener&&window.opener.postMessage(${JSON.stringify({
          access_token: token,
        })},${JSON.stringify(p.popup)});window.close();</script>`,
      );
    }
    const to = new URL(p.from);
    to.searchParams.set('access_token', token);
    return c.redirect(to.toString(), 302);
  });
}
