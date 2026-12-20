/**
 * Compiles the filter language of @base44/sdk (EntityFilterQuery in entities.types.d.ts,
 * MongoDB-style) into a Postgres boolean expression over a jsonb record column.
 *
 * Semantics follow MongoDB where the SDK types are silent:
 *  - {f: v} matches when f equals v, or f is an array that contains v.
 *  - {f: null} matches when f is null or missing.
 *  - $gt/$gte/$lt/$lte only compare values of the same JSON type (type bracketing),
 *    and match when any element of an array field satisfies them.
 *  - $ne / $nin / $not / $nor also match records where the field is missing.
 * Every generated expression is NULL-free (wrapped in COALESCE), so NOT works as expected.
 * All values and field paths are bound parameters; nothing from the request is spliced into SQL.
 */
import { Params, QueryError } from './params.ts';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const LOGICAL = new Set(['$and', '$or', '$nor']);
const FIELD_OPS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$regex', '$options', '$all', '$size', '$not']);
const CMP: Record<string, string> = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' };
const MAX_DEPTH = 12;

function isPlainObject(v: unknown): v is Record<string, Json> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isOperatorObject(v: unknown): v is Record<string, Json> {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  const ops = keys.filter((k) => k.startsWith('$'));
  if (ops.length > 0 && ops.length !== keys.length) {
    throw new QueryError('Cannot mix operators and plain fields in one condition');
  }
  return ops.length > 0;
}

const ok = (sql: string) => `COALESCE((${sql}), false)`;

export function compileFilter(query: unknown, p: Params, col = 'r.data'): string {
  if (query === undefined || query === null) return 'true';
  if (!isPlainObject(query)) throw new QueryError('Filter must be a JSON object');
  return compileDoc(query, p, col, 0);
}

function compileDoc(q: Record<string, Json>, p: Params, col: string, depth: number): string {
  if (depth > MAX_DEPTH) throw new QueryError('Filter is nested too deeply');
  const parts: string[] = [];
  for (const [key, value] of Object.entries(q)) {
    if (LOGICAL.has(key)) {
      if (!Array.isArray(value) || value.length === 0) throw new QueryError(`${key} needs a non-empty array`);
      const subs = value.map((v) => {
        if (!isPlainObject(v)) throw new QueryError(`${key} items must be objects`);
        return compileDoc(v, p, col, depth + 1);
      });
      if (key === '$and') parts.push(`(${subs.join(' AND ')})`);
      else if (key === '$or') parts.push(`(${subs.join(' OR ')})`);
      else parts.push(`NOT (${subs.join(' OR ')})`);
    } else if (key.startsWith('$')) {
      throw new QueryError(`Unsupported top-level operator ${key}`);
    } else {
      parts.push(compileField(key, value, p, col, depth));
    }
  }
  return parts.length ? `(${parts.join(' AND ')})` : 'true';
}

function compileField(field: string, cond: Json, p: Params, col: string, depth: number): string {
  const f = `(${col} #> ${p.path(field)})`;
  if (!isOperatorObject(cond)) return eq(f, cond, p);
  return compileOps(f, cond, p, depth);
}

function compileOps(f: string, ops: Record<string, Json>, p: Params, depth: number): string {
  if (depth > MAX_DEPTH) throw new QueryError('Filter is nested too deeply');
  const parts: string[] = [];
  for (const [op, v] of Object.entries(ops)) {
    if (!FIELD_OPS.has(op)) throw new QueryError(`Unsupported operator ${op}`);
    switch (op) {
      case '$eq':
        parts.push(eq(f, v, p));
        break;
      case '$ne':
        parts.push(`NOT ${eq(f, v, p)}`);
        break;
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
        parts.push(compare(f, CMP[op]!, v, p));
        break;
      case '$in':
        parts.push(inList(f, v, p, op));
        break;
      case '$nin':
        parts.push(`NOT ${inList(f, v, p, op)}`);
        break;
      case '$exists':
        if (typeof v !== 'boolean') throw new QueryError('$exists needs true or false');
        parts.push(v ? `(${f} IS NOT NULL)` : `(${f} IS NULL)`);
        break;
      case '$regex':
        parts.push(regex(f, v, ops.$options, p));
        break;
      case '$options':
        if (!('$regex' in ops)) throw new QueryError('$options needs $regex');
        break;
      case '$all':
        if (!Array.isArray(v)) throw new QueryError('$all needs an array');
        parts.push(v.length === 0 ? 'false' : `(${v.map((x) => eq(f, x, p)).join(' AND ')})`);
        break;
      case '$size':
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new QueryError('$size needs a non-negative integer');
        parts.push(ok(`jsonb_typeof(${f}) = 'array' AND jsonb_array_length(${f}) = ${p.add(v)}::int`));
        break;
      case '$not':
        if (!isOperatorObject(v)) throw new QueryError('$not needs an operator object');
        parts.push(`NOT ${compileOps(f, v, p, depth + 1)}`);
        break;
    }
  }
  return `(${parts.join(' AND ')})`;
}

/** Equality with MongoDB array semantics; null also matches a missing field. */
function eq(f: string, v: Json, p: Params): string {
  if (v === null) return ok(`${f} IS NULL OR ${f} = 'null'::jsonb OR (jsonb_typeof(${f}) = 'array' AND ${f} @> '[null]'::jsonb)`);
  const val = p.json(v);
  if (typeof v === 'object') {
    // exact document/array equality, or an array field holding an element exactly equal to v
    return ok(`${f} = ${val} OR (jsonb_typeof(${f}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(${f}) AS e(x) WHERE e.x = ${val}))`);
  }
  return ok(`${f} = ${val} OR (jsonb_typeof(${f}) = 'array' AND ${f} @> jsonb_build_array(${val}))`);
}

function compare(f: string, op: string, v: Json, p: Params): string {
  if (v === null || typeof v === 'object') throw new QueryError('Range operators need a string, number or boolean');
  const val = p.json(v);
  const t = `jsonb_typeof(${val})`;
  return ok(
    `(jsonb_typeof(${f}) = ${t} AND ${f} ${op} ${val}) OR ` +
      `(jsonb_typeof(${f}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(${f}) AS e(x) WHERE jsonb_typeof(e.x) = ${t} AND e.x ${op} ${val}))`,
  );
}

function inList(f: string, v: Json, p: Params, op: string): string {
  if (!Array.isArray(v)) throw new QueryError(`${op} needs an array`);
  if (v.length === 0) return 'false';
  if (v.length > 1000) throw new QueryError(`${op} accepts at most 1000 values`);
  return `(${v.map((x) => eq(f, x, p)).join(' OR ')})`;
}

const REGEX_FLAGS = /^[imsx]*$/;

function regex(f: string, pattern: Json, options: Json | undefined, p: Params): string {
  if (typeof pattern !== 'string') throw new QueryError('$regex needs a string');
  if (pattern.length > 512) throw new QueryError('$regex pattern too long');
  const flags = options === undefined ? '' : options;
  if (typeof flags !== 'string' || !REGEX_FLAGS.test(flags)) throw new QueryError('$options supports i, m, s, x');
  // Postgres ARE embedded options: i = case-insensitive, w = ^/$ also match at newlines (JS "m"),
  // x = expanded. JS "s" (dot matches newline) is already the Postgres default.
  const embedded = [...new Set(flags.replace(/s/g, '').replace(/m/g, 'w').split(''))].join('');
  const re = p.add(embedded ? `(?${embedded})${pattern}` : pattern);
  return ok(
    `(jsonb_typeof(${f}) = 'string' AND (${f} #>> '{}') ~ ${re}) OR ` +
      `(jsonb_typeof(${f}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(${f}) AS e(x) WHERE jsonb_typeof(e.x) = 'string' AND (e.x #>> '{}') ~ ${re}))`,
  );
}
