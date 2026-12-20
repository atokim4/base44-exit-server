/**
 * The HTTP surface @base44/sdk 0.8.67 calls: `${serverUrl}/api/apps/{appId}/…` (R2).
 * Routes not implemented answer 501 with the surface name, so an app fails loudly, not silently.
 */
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { serveStatic } from '@hono/node-server/serve-static';
import { mountGoogle } from './auth/google.ts';
import { mountPages } from './auth/pages.ts';
import type { Users } from './auth/users.ts';
import type { Config } from './config.ts';
import type { Caller } from './context.ts';
import { LIMITS, type EntityStore } from './entities/store.ts';
import { csvToRecords } from './import/csv.ts';
import { fieldsParam, jsonBody, objectBody, queryParam } from './http/body.ts';
import { HttpError, notFound, notImplemented, unauthorized } from './http/errors.ts';
import { QueryError } from './query/params.ts';

export interface AppDeps {
  config: Config;
  store: EntityStore;
  users: Users;
  /** Extra route groups (integrations, functions, files, Google login) mounted under /api. */
  extend?: (api: Hono<Env>) => void;
  /** Extra routes on the root app (file downloads). */
  root?: (app: Hono<Env>) => void;
}

export type Env = { Variables: { caller: Caller } };

const PG_BAD_INPUT = new Set(['2201B', '22P02', '22023', '2202E', '22003']);

export function errorResponse(c: Context, err: unknown) {
  if (err instanceof HttpError || err instanceof QueryError) {
    const status = err.status as 400;
    const code = err instanceof HttpError ? err.code : 'bad_request';
    return c.json({ message: err.message, detail: err.message, code }, status);
  }
  const pgCode = (err as { code?: string }).code;
  if (pgCode && PG_BAD_INPUT.has(pgCode)) {
    return c.json({ message: `Invalid query: ${(err as Error).message}`, detail: (err as Error).message, code: 'bad_request' }, 400);
  }
  if (pgCode === '23505') return c.json({ message: 'Duplicate value', detail: 'Duplicate value', code: 'conflict' }, 409);
  console.error('[base44-exit-server]', err);
  return c.json({ message: 'Internal server error', detail: 'Internal server error', code: 'internal' }, 500);
}

export function createApp(deps: AppDeps) {
  const { config, store, users } = deps;
  const app = new Hono<Env>();

  app.use(
    '/api/*',
    cors({
      origin: (origin) => (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin) ? origin : null),
      allowHeaders: ['Authorization', 'Content-Type', 'X-App-Id', 'X-Origin-URL', 'X-Base44-Anonymous-Id', 'on-behalf-of', 'Base44-Functions-Version', 'Base44-State', 'X-Base44-Build-Commit'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      maxAge: 600,
    }),
  );
  app.onError((err, c) => errorResponse(c, err));
  app.notFound((c) => c.json({ message: `No route for ${c.req.method} ${c.req.path}`, code: 'not_found' }, 404));

  app.get('/health', (c) => c.json({ ok: true }));
  deps.root?.(app);

  const api = new Hono<Env>();

  // Exported AuthContext.jsx calls this first. On a private app without a valid token it
  // expects 403 with extra_data.reason = "auth_required" and then calls redirectToLogin().
  api.get('/apps/public/prod/public-settings/by-id/:appId', async (c) => {
    if (c.req.param('appId') !== config.appId) throw notFound('App not found');
    if (config.publicSettings.startsWith('private')) {
      const who = await users.resolve(c.req.header('authorization'), undefined).catch(() => ({ kind: 'anon' as const }));
      if (who.kind === 'anon') {
        return c.json({ message: 'Authentication required', detail: 'Authentication required', extra_data: { reason: 'auth_required' } }, 403);
      }
    }
    return c.json({ id: config.appId, public_settings: config.publicSettings });
  });
  // the vite plugin proxies /api/app-logs too; page-view logging is accepted and dropped
  api.post('/app-logs/:appId/log-user-in-app/:page', (c) => c.json({ success: true }));

  const scoped = new Hono<Env>();
  scoped.use('*', async (c, next) => {
    if (c.req.param('appId') !== config.appId) throw notFound('App not found');
    // a stale token must not block login, registration or password reset
    const lenient = /\/auth\/(login|register|verify-otp|resend-otp|reset-password-request|reset-password)$/.test(c.req.path);
    const resolving = users.resolve(c.req.header('authorization'), c.req.header('on-behalf-of'));
    c.set('caller', lenient ? await resolving.catch((): Caller => ({ kind: 'anon' })) : await resolving);
    await next();
  });
  const caller = (c: Context<Env>) => c.get('caller');
  const needUser = (c: Context<Env>) => {
    const who = caller(c);
    if (who.kind === 'anon') throw unauthorized();
    return who;
  };
  /** private_with_login apps refuse anonymous data access. */
  const dataCaller = (c: Context<Env>) => {
    const who = caller(c);
    if (who.kind === 'anon' && config.publicSettings.includes('private')) throw unauthorized();
    return who;
  };

  // ---- auth -------------------------------------------------------------------
  scoped.post('/auth/login', async (c) => c.json(await users.login(await objectBody(c))));
  scoped.post('/auth/register', async (c) => c.json(await users.register(await objectBody(c))));
  scoped.post('/auth/verify-otp', async (c) => c.json(await users.verifyOtp(await objectBody(c))));
  scoped.post('/auth/resend-otp', async (c) => c.json(await users.resendOtp(await objectBody(c))));
  scoped.post('/auth/reset-password-request', async (c) => c.json(await users.resetPasswordRequest(await objectBody(c))));
  scoped.post('/auth/reset-password', async (c) => c.json(await users.resetPassword(await objectBody(c))));
  scoped.post('/auth/change-password', async (c) => c.json(await users.changePassword(caller(c), await objectBody(c))));
  scoped.post('/users/invite-user', async (c) => c.json(await users.invite(caller(c), await objectBody(c))));
  scoped.post('/runtime/users/invite-user', async (c) => c.json(await users.invite(caller(c), await objectBody(c))));

  scoped.get('/entities/User/me', async (c) => {
    const who = needUser(c);
    const me = who.kind === 'user' ? who.user : who.onBehalfOf;
    if (!me) throw unauthorized();
    return c.json(store.project('User', me, who));
  });
  scoped.put('/entities/User/me', async (c) => {
    const who = needUser(c);
    const me = who.kind === 'user' ? who.user : who.onBehalfOf;
    if (!me) throw unauthorized();
    // updateMe acts as the user (never as service), so identity fields stay admin-only
    return c.json(await store.update('User', me.id, await jsonBody(c), { kind: 'user', user: me }));
  });

  // ---- analytics: accepted and stored, never forwarded ---------------------------
  scoped.post('/analytics/track/batch', async (c) => {
    const body = await jsonBody(c);
    const events = Array.isArray(body) ? body : Array.isArray((body as { events?: unknown[] }).events) ? (body as { events: unknown[] }).events : [];
    const who = caller(c);
    const userId = who.kind === 'user' ? who.user.id : null;
    for (const e of events.slice(0, 100)) {
      await store.db.query(`INSERT INTO b44_events (app_id, user_id, event) VALUES ($1, $2, $3::jsonb)`, [config.appId, userId, JSON.stringify(e)]);
    }
    return c.json({ success: true, accepted: Math.min(events.length, 100) });
  });

  // ---- entities ---------------------------------------------------------------
  scoped.get('/entities/:entity/v2/list', async (c) =>
    c.json(
      await store.listPage(c.req.param('entity'), dataCaller(c), {
        q: queryParam(c),
        sort: c.req.query('sort'),
        limit: c.req.query('limit'),
        cursor: c.req.query('cursor'),
        fields: fieldsParam(c),
        distinct: c.req.query('distinct'),
      }),
    ),
  );
  scoped.get('/entities/:entity/count', async (c) => c.json({ count: await store.count(c.req.param('entity'), dataCaller(c), queryParam(c)) }));
  scoped.post('/entities/:entity/aggregate', async (c) => c.json(await store.aggregate(c.req.param('entity'), dataCaller(c), await objectBody(c))));
  scoped.post('/entities/:entity/bulk', async (c) => c.json(await store.bulkCreate(c.req.param('entity'), await jsonBody(c), dataCaller(c))));
  scoped.put('/entities/:entity/bulk', async (c) => c.json(await store.bulkUpdate(c.req.param('entity'), await jsonBody(c), dataCaller(c))));
  scoped.patch('/entities/:entity/update-many', async (c) => {
    const b = await objectBody(c);
    return c.json(await store.updateMany(c.req.param('entity'), b.query, b.data, dataCaller(c)));
  });
  scoped.post('/entities/:entity/upsert', async (c) => {
    const b = await objectBody(c);
    return c.json(await store.upsert(c.req.param('entity'), b.records, b.key, dataCaller(c)));
  });
  // importEntities(file): CSV rows become new records owned by the caller, under the usual rules
  scoped.post('/entities/:entity/import', async (c) => {
    const who = dataCaller(c);
    const form = await c.req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') return c.json({ status: 'error', details: 'Send the CSV as multipart field "file"', output: null }, 400);
    if (file.size > 10 * 1024 * 1024) return c.json({ status: 'error', details: 'File too large (10 MB max)', output: null }, 413);
    const entity = c.req.param('entity');
    try {
      const { records } = csvToRecords(await file.text(), store.schemas.get(entity));
      const output: Record<string, unknown>[] = [];
      for (let i = 0; i < records.length; i += LIMITS.batch) output.push(...(await store.bulkCreate(entity, records.slice(i, i + LIMITS.batch), who)));
      return c.json({ status: 'success', details: `${output.length} records imported`, output });
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) return c.json({ status: 'error', details: e.message, output: null }, e.status as 400);
      throw e;
    }
  });
  scoped.get('/entities/:entity', async (c) =>
    c.json(
      await store.listArray(c.req.param('entity'), dataCaller(c), {
        q: queryParam(c),
        sort: c.req.query('sort'),
        limit: c.req.query('limit'),
        skip: c.req.query('skip'),
        fields: fieldsParam(c),
      }),
    ),
  );
  scoped.post('/entities/:entity', async (c) => c.json(await store.create(c.req.param('entity'), await jsonBody(c), dataCaller(c))));
  scoped.delete('/entities/:entity', async (c) => c.json(await store.deleteMany(c.req.param('entity'), await jsonBody(c), dataCaller(c))));
  scoped.get('/entities/:entity/:id', async (c) => c.json(await store.get(c.req.param('entity'), c.req.param('id'), dataCaller(c))));
  scoped.put('/entities/:entity/:id', async (c) => c.json(await store.update(c.req.param('entity'), c.req.param('id'), await jsonBody(c), dataCaller(c))));
  scoped.delete('/entities/:entity/:id', async (c) => c.json(await store.delete(c.req.param('entity'), c.req.param('id'), dataCaller(c))));

  deps.extend?.(scoped);

  // everything else the SDK can call: say exactly what is missing
  scoped.all('*', (c) => {
    const rest = c.req.path.replace(/^\/api\/apps\/[^/]+\//, '');
    throw notImplemented(`Not supported by base44-exit-server: ${c.req.method} ${rest.split('/').slice(0, 2).join('/')}`);
  });

  mountPages(app, config, () => config.google !== null);
  if (config.google) mountGoogle(app, config, users, config.google);
  if (!config.google) {
    app.get('/api/apps/auth/login', (c) => c.json({ message: 'Google sign-in is not configured on this server (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)', code: 'not_configured' }, 501));
  }
  api.route('/apps/:appId', scoped);
  app.route('/api', api);
  if (config.staticDir) {
    // single-page app: real files first, then index.html for client-side routes
    app.use('/*', serveStatic({ root: config.staticDir }));
    app.get('*', serveStatic({ root: config.staticDir, path: 'index.html' }));
  }
  return app;
}
