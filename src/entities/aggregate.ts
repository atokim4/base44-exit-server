/**
 * aggregate(spec): group-by with count/sum/avg/min/max/countDistinct, date buckets, having,
 * sort and limit, computed in Postgres. Output keys follow the SDK docs examples:
 * the group field names, "count", "sum_<f>", "avg_<f>", "min_<f>", "max_<f>", "count_distinct_<f>".
 */
import { badRequest } from '../http/errors.ts';
import { compileFilter } from '../query/filter.ts';
import { Params, splitPath } from '../query/params.ts';
import { parseSort } from '../query/sort.ts';

export interface AggregateSpec {
  query?: unknown;
  groupBy?: string | string[];
  dateBucket?: { field: string; unit: 'day' | 'week' | 'month' | 'year' };
  count?: boolean;
  sum?: string | string[];
  avg?: string | string[];
  min?: string | string[];
  max?: string | string[];
  countDistinct?: string;
  having?: Record<string, unknown>;
  sort?: string;
  limit?: number;
}

const UNITS = new Set(['day', 'week', 'month', 'year']);
const list = (v: string | string[] | undefined, name: string): string[] => {
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  if (!arr.every((x) => typeof x === 'string')) throw badRequest(`${name} must name fields`);
  arr.forEach((f) => splitPath(f));
  return arr;
};

/** Returns SQL that yields one jsonb "row" per group, given the WHERE clause already built into `p`. */
export function aggregateSql(spec: AggregateSpec, where: string, p: Params, maxRows: number): { sql: string; limit: number } {
  const groups = list(spec.groupBy, 'groupBy');
  const pairs: string[] = [];
  const groupExprs: string[] = [];
  for (const g of groups) {
    const e = `(r.data #> ${p.path(g)})`;
    groupExprs.push(e);
    pairs.push(`${p.add(g)}::text, ${e}`);
  }
  if (spec.dateBucket) {
    const { field, unit } = spec.dateBucket;
    if (typeof field !== 'string' || !UNITS.has(unit)) throw badRequest('dateBucket needs a field and a unit of day, week, month or year');
    const raw = `(r.data #>> ${p.path(field)})`;
    const e = `(CASE WHEN ${raw} ~ '^\\d{4}-\\d{2}-\\d{2}' THEN to_char(date_trunc(${p.add(unit)}, left(${raw}, 10)::date), 'YYYY-MM-DD') END)`;
    groupExprs.push(e);
    pairs.push(`${p.add(field)}::text, to_jsonb(${e})`);
  }
  const num = (f: string) => `(CASE WHEN jsonb_typeof(r.data #> ${p.path(f)}) = 'number' THEN (r.data #> ${p.path(f)})::numeric END)`;
  const measures: [string, string][] = [];
  const wantsCount = spec.count === true || (spec.count !== false && spec.countDistinct === undefined);
  if (wantsCount) measures.push(['count', 'count(*)']);
  for (const f of list(spec.sum, 'sum')) measures.push([`sum_${f}`, `coalesce(sum(${num(f)}), 0)`]);
  for (const f of list(spec.avg, 'avg')) measures.push([`avg_${f}`, `avg(${num(f)})`]);
  for (const f of list(spec.min, 'min')) measures.push([`min_${f}`, `min(NULLIF(r.data #> ${p.path(f)}, 'null'::jsonb))`]);
  for (const f of list(spec.max, 'max')) measures.push([`max_${f}`, `max(NULLIF(r.data #> ${p.path(f)}, 'null'::jsonb))`]);
  if (spec.countDistinct !== undefined) {
    const [f] = list(spec.countDistinct, 'countDistinct');
    measures.push([`count_distinct_${f}`, `count(DISTINCT NULLIF(r.data #> ${p.path(f!)}, 'null'::jsonb))`]);
  }
  if (measures.length === 0) measures.push(['count', 'count(*)']);
  for (const [k, e] of measures) pairs.push(`${p.add(k)}::text, to_jsonb(${e})`);
  if (pairs.length > 50) throw badRequest('Too many groups or measures');

  const limitRaw = spec.limit ?? maxRows;
  if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1) throw badRequest('limit must be a positive integer');
  const limit = Math.min(limitRaw, maxRows);

  const inner = `SELECT jsonb_build_object(${pairs.join(', ')}) AS row FROM b44_records r WHERE ${where}${
    groupExprs.length ? ` GROUP BY ${groupExprs.join(', ')}` : ''
  }`;
  const having = spec.having ? compileFilter(spec.having, p, 'a.row') : 'true';
  const order = spec.sort
    ? parseSort(spec.sort).map((k) => `NULLIF(a.row #> ${p.path(k.field)}, 'null'::jsonb) ${k.desc ? 'DESC' : 'ASC'} NULLS LAST`).join(', ')
    : groups.length || spec.dateBucket
      ? [...groups, ...(spec.dateBucket ? [spec.dateBucket.field] : [])].map((g) => `a.row #> ${p.path(g)} ASC NULLS LAST`).join(', ')
      : '1';
  return { sql: `SELECT a.row FROM (${inner}) a WHERE ${having} ORDER BY ${order} LIMIT ${p.add(limit + 1)}`, limit };
}
