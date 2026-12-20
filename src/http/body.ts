import type { Context } from 'hono';
import { badRequest } from './errors.ts';

const MAX_JSON = 5 * 1024 * 1024;

/** Reads a JSON body (or an empty object when there is none). */
export async function jsonBody(c: Context): Promise<unknown> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_JSON) throw badRequest('Request body too large');
  const text = await c.req.text();
  if (!text.trim()) return {};
  if (text.length > MAX_JSON) throw badRequest('Request body too large');
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('Body is not valid JSON');
  }
}

export async function objectBody(c: Context): Promise<Record<string, unknown>> {
  const b = await jsonBody(c);
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw badRequest('Body must be a JSON object');
  return b as Record<string, unknown>;
}

/** The SDK sends filters as ?q=<JSON>. */
export function queryParam(c: Context): unknown {
  const q = c.req.query('q');
  if (q === undefined || q === '') return undefined;
  try {
    return JSON.parse(q);
  } catch {
    throw badRequest('q is not valid JSON');
  }
}

export function fieldsParam(c: Context): string[] | undefined {
  const f = c.req.query('fields');
  return f ? f.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
}
