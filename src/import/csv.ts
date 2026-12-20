/**
 * Imports the per-entity CSV files Base44's Data page exports.
 * Ids and creator fields are kept as they are, so references between entities and owner
 * rules like { created_by_id: "{{user.id}}" } keep working; import User.csv first so the
 * same people get the same ids (they then sign in with Google or set a password via reset).
 */
import { badRequest } from '../http/errors.ts';
import { newId } from '../ids.ts';
import type { EntitySchema, PropertySchema } from '../entities/schema.ts';

/** RFC 4180 CSV (quoted fields, "" escapes, CRLF or LF, BOM tolerated). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let quoted = false;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (quoted) throw badRequest('CSV has an unterminated quoted field');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

const SYSTEM_STRINGS = new Set(['id', 'created_date', 'updated_date', 'created_by', 'created_by_id']);

function typed(raw: string, prop: PropertySchema | undefined, column: string): unknown {
  if (raw === '') return undefined;
  if (SYSTEM_STRINGS.has(column)) return raw;
  if (column === 'is_sample') return raw.toLowerCase() === 'true';
  const types = prop ? (Array.isArray(prop.type) ? prop.type : [prop.type]) : [];
  const t = types.find((x) => x && x !== 'null');
  switch (t) {
    case 'number':
    case 'integer': {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw badRequest(`${column}: "${raw}" is not a number`);
      return n;
    }
    case 'boolean': {
      const v = raw.trim().toLowerCase();
      if (v === 'true' || v === '1') return true;
      if (v === 'false' || v === '0') return false;
      throw badRequest(`${column}: "${raw}" is not true/false`);
    }
    case 'array':
    case 'object':
      try {
        return JSON.parse(raw);
      } catch {
        if (t === 'array') return raw.split(',').map((s) => s.trim()).filter(Boolean);
        throw badRequest(`${column}: not valid JSON`);
      }
    case 'string':
      return raw;
    default: {
      // schemaless column: keep JSON arrays/objects as structures, everything else as text
      const s = raw.trim();
      if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
        try {
          return JSON.parse(s);
        } catch {
          return raw;
        }
      }
      return raw;
    }
  }
}

export interface CsvImportResult {
  records: Record<string, unknown>[];
  keptIds: number;
  newIds: number;
}

export function csvToRecords(text: string, schema: EntitySchema | undefined, now = new Date()): CsvImportResult {
  const rows = parseCsv(text);
  const header = rows.shift();
  if (!header || header.length === 0) throw badRequest('CSV has no header row');
  const cols = header.map((h) => h.trim());
  const seen = new Set<string>();
  for (const c of cols) {
    if (!c) throw badRequest('CSV header has an empty column name');
    if (seen.has(c)) throw badRequest(`CSV header repeats column ${c}`);
    seen.add(c);
  }
  let keptIds = 0;
  let newIds = 0;
  const ids = new Set<string>();
  const ts = now.toISOString();
  const records = rows.map((r, line) => {
    if (r.length !== cols.length) throw badRequest(`CSV line ${line + 2} has ${r.length} fields, header has ${cols.length}`);
    const rec: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      const v = typed(r[i]!, schema?.properties[c], c);
      if (v !== undefined) rec[c] = v;
    });
    if (typeof rec.id === 'string' && rec.id) keptIds++;
    else {
      rec.id = newId(now.getTime());
      newIds++;
    }
    if (ids.has(rec.id as string)) throw badRequest(`CSV repeats id ${rec.id}`);
    ids.add(rec.id as string);
    rec.created_date ??= ts;
    rec.updated_date ??= rec.created_date;
    rec.created_by ??= null;
    rec.created_by_id ??= null;
    rec.is_sample ??= false;
    return rec;
  });
  return { records, keptIds, newIds };
}

/** Users from User.csv: identity fields normalised, verified (they owned the account on Base44). */
export function toUserRecords(records: Record<string, unknown>[], appId: string): Record<string, unknown>[] {
  return records.map((r) => {
    const email = typeof r.email === 'string' ? r.email.trim().toLowerCase() : '';
    if (!email) throw badRequest(`User ${r.id} has no email`);
    const role = r.role === 'admin' ? 'admin' : 'user';
    return { ...r, email, role, _app_role: role, app_id: appId, is_service: false, is_verified: true, disabled: r.disabled === true ? true : null, full_name: r.full_name ?? null };
  });
}
