import type { Hono } from 'hono';
import type { Env } from '../app.ts';
import { notFound } from '../http/errors.ts';
import { runHandler, type LoadedFunctions } from './runtime.ts';

export interface FunctionRouteSettings {
  appId: string;
  /** URL the function's own SDK client should call (normally this server on loopback). */
  internalUrl: string | null;
  serviceToken: string;
  timeoutMs: number;
  maxBodyBytes: number;
}

/** POST /api/apps/{appId}/functions/{name}: functions.invoke(name, data). */
export function mountFunctions(api: Hono<Env>, fns: LoadedFunctions, s: FunctionRouteSettings): void {
  api.post('/functions/:name', async (c) => {
    const name = c.req.param('name');
    const h = fns.handlers.get(name);
    if (!h) {
      const why = fns.failed.get(name);
      throw notFound(why ? `Function ${name} failed to load: ${why}` : `Function ${name} not found`);
    }
    const body = await c.req.arrayBuffer();
    if (body.byteLength > s.maxBodyBytes) return c.json({ message: 'Request body too large' }, 413);
    const headers = new Headers();
    for (const k of ['content-type', 'authorization', 'accept', 'base44-functions-version', 'x-origin-url']) {
      const v = c.req.header(k);
      if (v) headers.set(k, v);
    }
    // a service-token caller must not be able to act as service inside the function via Authorization
    const caller = c.get('caller');
    if (caller.kind === 'service') headers.delete('authorization');
    const apiUrl = s.internalUrl ?? new URL(c.req.url).origin;
    headers.set('Base44-App-Id', s.appId);
    headers.set('Base44-Api-Url', apiUrl);
    headers.set('Base44-Service-Authorization', `Bearer ${s.serviceToken}`);
    const req = new Request(`${apiUrl}/functions/${encodeURIComponent(name)}`, { method: 'POST', headers, body: body.byteLength ? body : undefined });
    return runHandler(h, req, s.timeoutMs);
  });
}
