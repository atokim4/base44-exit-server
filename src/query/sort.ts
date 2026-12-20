import { Params, QueryError, splitPath } from './params.ts';

export interface SortKey {
  field: string;
  desc: boolean;
}

/** "-created_date", "+title", "title", or several joined by commas. Default: newest first. */
export function parseSort(sort: string | undefined | null): SortKey[] {
  const raw = (sort ?? '').trim();
  if (!raw) return [{ field: 'created_date', desc: true }];
  const keys = raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const desc = s.startsWith('-');
    const field = s.replace(/^[-+]/, '');
    splitPath(field);
    return { field, desc };
  });
  if (keys.length > 4) throw new QueryError('At most 4 sort fields');
  return keys;
}

/** ORDER BY over jsonb values; JSON null and missing sort last in both directions; id breaks ties. */
export function orderBy(keys: SortKey[], p: Params, col = 'r.data'): string {
  const parts = keys.map((k) => `NULLIF(${col} #> ${p.path(k.field)}, 'null'::jsonb) ${k.desc ? 'DESC' : 'ASC'} NULLS LAST`);
  const last = keys[keys.length - 1];
  parts.push(`r.id ${last?.desc ? 'DESC' : 'ASC'}`);
  return parts.join(', ');
}
