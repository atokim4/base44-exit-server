/**
 * Runs exported Base44 backend functions (base44/functions/<name>/entry.ts, Deno style) on Node,
 * without editing them: a minimal Deno global (serve, env) captures each handler, the module
 * hooks map npm: specifiers, and invocations forward the caller's token plus the headers
 * createClientFromRequest() reads (R12), so the function's own SDK calls land on this server.
 * Functions are the app owner's code and run in-process: treat them as trusted.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { register } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Handler = (req: Request) => Response | Promise<Response>;

const ENTRY_NAMES = ['entry.ts', 'entry.js', 'index.ts', 'index.js', 'main.ts', 'main.js'];
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,80}$/;
let hooksRegistered = false;
let loading: string | null = null;
const captured = new Map<string, Handler>();

function installDenoShim(): void {
  const g = globalThis as Record<string, unknown>;
  if (g.Deno && (g.Deno as { __b44?: boolean }).__b44) return;
  if (g.Deno) throw new Error('A real Deno global exists; run base44-exit-server on Node');
  g.Deno = {
    __b44: true,
    serve(a: unknown, b?: unknown) {
      const h = (typeof a === 'function' ? a : typeof b === 'function' ? b : (a as { handler?: unknown })?.handler) as Handler | undefined;
      if (!loading || typeof h !== 'function') throw new Error('Deno.serve was called outside function loading');
      captured.set(loading, h);
      return { finished: Promise.resolve(), shutdown: async () => {}, addr: { hostname: '127.0.0.1', port: 0 } };
    },
    env: {
      get: (k: string) => process.env[k],
      has: (k: string) => k in process.env,
      toObject: () => ({ ...process.env }),
    },
  };
}

function entryFor(dir: string, name: string): string | null {
  const asDir = join(dir, name);
  if (statSync(asDir).isDirectory()) {
    const f = ENTRY_NAMES.map((e) => join(asDir, e)).find((p) => existsSync(p));
    return f ?? null;
  }
  return /\.(ts|js|mjs)$/.test(name) ? asDir : null;
}

export interface LoadedFunctions {
  handlers: Map<string, Handler>;
  failed: Map<string, string>;
}

export async function loadFunctions(dir: string, serverRoot: string): Promise<LoadedFunctions> {
  if (!hooksRegistered) {
    register(new URL('./hooks.mjs', import.meta.url), { data: { fallbackBase: pathToFileURL(join(resolve(serverRoot), 'package.json')).href } });
    hooksRegistered = true;
  }
  installDenoShim();
  const handlers = new Map<string, Handler>();
  const failed = new Map<string, string>();
  for (const item of readdirSync(dir).sort()) {
    const name = item.replace(/\.(ts|js|mjs)$/, '');
    if (!NAME.test(name)) continue;
    const entry = entryFor(dir, item);
    if (!entry) continue;
    loading = name;
    try {
      await import(pathToFileURL(resolve(entry)).href);
      const h = captured.get(name);
      if (h) handlers.set(name, h);
      else failed.set(name, 'module did not call Deno.serve');
    } catch (e) {
      failed.set(name, (e as Error).message.split('\n')[0] ?? 'failed to load');
    } finally {
      loading = null;
    }
  }
  return { handlers, failed };
}

/** Calls a handler with a timeout; errors become a 500 JSON response like a crashed function. */
export async function runHandler(h: Handler, req: Request, timeoutMs: number): Promise<Response> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Response>((r) => {
    timer = setTimeout(() => r(Response.json({ error: 'Function timed out' }, { status: 504 })), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => h(req)), timeout]);
  } catch (e) {
    console.error('[base44-exit-server] function error:', e);
    return Response.json({ error: (e as Error).message ?? 'Function failed' }, { status: 500 });
  } finally {
    clearTimeout(timer);
  }
}
