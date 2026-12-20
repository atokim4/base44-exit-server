import { serve, type ServerType } from '@hono/node-server';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_ID, startServer } from './harness.ts';

type S = Awaited<ReturnType<typeof startServer>>;
const status = async (p: Promise<unknown>) => p.then(() => 200, (e) => (e as { status?: number }).status);

describe('hosted pages and redirects', () => {
  let s: S;
  beforeAll(async () => {
    s = await startServer({ APP_URL: 'https://app.example.com', PUBLIC_SETTINGS: 'private_with_login' });
  });
  afterAll(() => s.close());

  it('/login is a strict-CSP page that only redirects to allowed origins', async () => {
    const ok = await fetch(`${s.url}/login?from_url=${encodeURIComponent('https://app.example.com/orders?x=1')}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-security-policy')).toMatch(/default-src 'none'; style-src 'nonce-/);
    const html = await ok.text();
    expect(html).toContain('"https://app.example.com/orders?x=1"');
    const evil = await (await fetch(`${s.url}/login?from_url=${encodeURIComponent('https://evil.example.net/steal')}`)).text();
    expect(evil).not.toContain('evil.example.net');
    expect(evil).toContain('"https://app.example.com/"');
  });

  it('logout redirects only to allowed origins', async () => {
    const r = await fetch(`${s.url}/api/apps/auth/logout?from_url=${encodeURIComponent('https://evil.example.net/')}`, { redirect: 'manual' });
    expect(r.headers.get('location')).toBe('https://app.example.com/');
  });

  it('private app: public-settings says auth_required until a valid token is sent', async () => {
    const anon = await fetch(`${s.url}/api/apps/public/prod/public-settings/by-id/${APP_ID}`);
    expect(anon.status).toBe(403);
    expect((await anon.json()).extra_data.reason).toBe('auth_required');
    const { token } = await s.user('owner@example.com');
    const authed = await fetch(`${s.url}/api/apps/public/prod/public-settings/by-id/${APP_ID}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(await authed.json()).toEqual({ id: APP_ID, public_settings: 'private_with_login' });
    expect(await status(s.client().entities.Post.list())).toBe(401);
  });

  it('unknown SDK surfaces fail loudly with 501', async () => {
    const r = await fetch(`${s.url}/api/apps/${APP_ID}/payments/purchases`);
    expect(r.status).toBe(501);
    expect((await r.json()).message).toContain('payments/purchases');
  });
});

describe('email verification, reset and password change', () => {
  let s: S;
  beforeAll(async () => {
    s = await startServer({ REQUIRE_EMAIL_VERIFICATION: 'true' });
  });
  afterAll(() => s.close());

  it('register -> code by email -> verifyOtp -> token', async () => {
    const c = s.client();
    const r = await c.auth.register({ email: 'Neo@Example.com', password: 'there is no spoon' });
    expect(r).toMatchObject({ requires_verification: true });
    expect(await status(c.auth.loginViaEmailPassword('neo@example.com', 'there is no spoon'))).toBe(403);
    const code = /code is (\d{6})/.exec(s.mailer.sent.at(-1)!.text!)![1]!;
    expect(await status(c.auth.verifyOtp({ email: 'neo@example.com', otpCode: '000000' === code ? '111111' : '000000' }))).toBe(400);
    const v = await c.auth.verifyOtp({ email: 'neo@example.com', otpCode: code });
    expect(v.access_token).toBeTruthy();
    expect(await status(c.auth.verifyOtp({ email: 'neo@example.com', otpCode: code }))).toBe(400); // single use
    const login = await c.auth.loginViaEmailPassword('neo@example.com', 'there is no spoon');
    expect(login.user.email).toBe('neo@example.com');
  });

  it('reset link sets a new password and revokes old sessions', async () => {
    const c = s.client();
    const before = await c.auth.loginViaEmailPassword('neo@example.com', 'there is no spoon');
    await c.auth.resetPasswordRequest('neo@example.com');
    const token = decodeURIComponent(/token=([^\s]+)/.exec(s.mailer.sent.at(-1)!.text!)![1]!);
    await c.auth.resetPassword({ resetToken: token, newPassword: 'follow the white rabbit' });
    expect(await status(s.client(before.access_token).auth.me())).toBe(401);
    expect(await status(c.auth.resetPassword({ resetToken: token, newPassword: 'again and again' }))).toBe(400);
    const after = await s.client().auth.loginViaEmailPassword('neo@example.com', 'follow the white rabbit');
    const me = s.client(after.access_token);
    await me.auth.changePassword({ userId: after.user.id, currentPassword: 'follow the white rabbit', newPassword: 'red pill blue pill' });
    expect(await status(me.auth.me())).toBe(401); // token version bumped
  });

  it('unknown emails get the same answer (no account probing)', async () => {
    const c = s.client();
    const a = await c.auth.resetPasswordRequest('nobody@example.com');
    const b = await c.auth.resetPasswordRequest('neo@example.com');
    expect(a).toEqual(b);
  });
});

describe('Google sign-in (stub OpenID provider)', () => {
  let s: S;
  let idp: ServerType;
  let idpUrl = '';
  let claimsOverride: Record<string, unknown> = {};
  const codes = new Map<string, { challenge: string; nonce: string }>();

  beforeAll(async () => {
    const g = new Hono();
    g.get('/auth', (c) => {
      const code = `code-${codes.size}`;
      codes.set(code, { challenge: c.req.query('code_challenge')!, nonce: c.req.query('nonce')! });
      const back = new URL(c.req.query('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', c.req.query('state')!);
      return c.redirect(back.toString());
    });
    g.post('/token', async (c) => {
      const f = await c.req.parseBody();
      const pending = codes.get(String(f.code));
      const challenge = createHash('sha256').update(String(f.code_verifier)).digest('base64url');
      if (!pending || pending.challenge !== challenge || f.client_secret !== 'gsecret') return c.json({ error: 'invalid_grant' }, 400);
      const claims = { iss: 'https://accounts.google.com', aud: 'gclient', exp: Math.floor(Date.now() / 1000) + 300, nonce: pending.nonce, email: 'Gina@Example.com', email_verified: true, name: 'Gina', ...claimsOverride };
      const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return c.json({ id_token: `${part({ alg: 'RS256' })}.${part(claims)}.sig` });
    });
    idp = await new Promise((r) => {
      const srv = serve({ fetch: g.fetch, port: 0, hostname: '127.0.0.1' }, () => r(srv));
    });
    idpUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    s = await startServer({ GOOGLE_CLIENT_ID: 'gclient', GOOGLE_CLIENT_SECRET: 'gsecret', GOOGLE_AUTH_URL: `${idpUrl}/auth`, GOOGLE_TOKEN_URL: `${idpUrl}/token`, APP_URL: 'http://localhost:5173' });
  });
  afterAll(async () => {
    await s.close();
    await new Promise<void>((r) => idp.close(() => r()));
  });

  /** Follows the redirect chain like a browser, carrying the state cookie. */
  async function signIn(fromUrl: string) {
    const start = await fetch(`${s.url}/api/apps/auth/login?app_id=${APP_ID}&from_url=${encodeURIComponent(fromUrl)}`, { redirect: 'manual' });
    const cookie = start.headers.get('set-cookie')!.split(';')[0]!;
    const atIdp = await fetch(start.headers.get('location')!, { redirect: 'manual' });
    const cb = await fetch(atIdp.headers.get('location')!.replace(/^http:\/\/localhost:\d+/, s.url), { redirect: 'manual', headers: { cookie } });
    return cb;
  }

  it('code + PKCE + nonce -> redirect to from_url with access_token that works with the SDK', async () => {
    const cb = await signIn('http://localhost:5173/dashboard');
    expect(cb.status).toBe(302);
    const to = new URL(cb.headers.get('location')!);
    expect(to.origin + to.pathname).toBe('http://localhost:5173/dashboard');
    const me = await s.client(to.searchParams.get('access_token')!).auth.me();
    expect(me).toMatchObject({ email: 'gina@example.com', full_name: 'Gina', is_verified: true });
  });

  it('refuses unverified emails, wrong audience and replayed state', async () => {
    claimsOverride = { email_verified: false };
    expect((await signIn('http://localhost:5173/')).status).toBe(403);
    claimsOverride = { aud: 'someone-else' };
    expect((await signIn('http://localhost:5173/')).status).toBe(403);
    claimsOverride = {};
    const noCookie = await fetch(`${s.url}/api/apps/auth/google/callback?code=code-0&state=x`);
    expect(noCookie.status).toBe(400);
  });
});

describe('brute-force limits', () => {
  let s: S;
  beforeAll(async () => {
    s = await startServer();
    await s.user('target@example.com');
  });
  afterAll(() => s.close());

  it('locks login for an email after 10 failures, then refuses even the right password', async () => {
    const codes: (number | undefined)[] = [];
    for (let i = 0; i < 11; i++) codes.push(await status(s.client().auth.loginViaEmailPassword('target@example.com', `wrong guess ${i}`)));
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
    expect(await status(s.client().auth.loginViaEmailPassword('target@example.com', 'correct horse battery'))).toBe(429);
  });
});
