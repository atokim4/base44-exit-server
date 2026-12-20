/**
 * Entity operations with Base44 semantics: every call goes through row-level rules
 * (in SQL for set-based reads/writes, via the same filter language for single records)
 * and field-level rules (writes rejected, unreadable fields omitted).
 */
import { Query } from 'mingo';
import type { Caller } from '../context.ts';
import { actingUser } from '../context.ts';
import type { Db } from '../db/db.ts';
import { badRequest, forbidden, notFound } from '../http/errors.ts';
import { newId } from '../ids.ts';
import { compileFilter } from '../query/filter.ts';
import { Params, splitPath } from '../query/params.ts';
import { orderBy, parseSort } from '../query/sort.ts';
import { aggregateSql, type AggregateSpec } from './aggregate.ts';
import { decide, fieldDecision, type Decision, type Op } from './rls.ts';
import { stripSystem, validateInput, type EntitySchema } from './schema.ts';
import { applyUpdate, validateUpdate } from './update-ops.ts';

export type Doc = Record<string, unknown>;

export const LIMITS = {
  arrayDefault: 5000, // SDK docs: list()/filter() limit defaults to 5000
  arrayMax: 5000,
  pageDefault: 100, // SDK sends 100 when no limit is given
  pageMax: 1000,
  batch: 500, // bulkCreate/bulkUpdate/upsert/updateMany batch size (SDK docs)
  aggregateRows: 1000,
} as const;

export interface StoreOptions {
  db: Db;
  appId: string;
  schemas: Map<string, EntitySchema>;
  /** Reject entities that have no schema file (default: accept, like a schemaless collection). */
  strictEntities?: boolean;
  now?: () => Date;
}

const ENTITY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function matches(filter: Doc, record: Doc): boolean {
  return new Query(filter).test(record);
}

function allowsRecord(d: Decision, record: Doc): boolean {
  return d.kind === 'allow' || (d.kind === 'filter' && matches(d.filter, record));
}

function ruleSql(d: Decision, p: Params): string {
  if (d.kind === 'allow') return 'true';
  if (d.kind === 'deny') return 'false';
  return compileFilter(d.filter, p);
}

function clampInt(v: unknown, def: number, max: number, name: string): number {
  if (v === undefined || v === null || v === '') return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 0) throw badRequest(`${name} must be a non-negative integer`);
  return Math.min(n, max);
}

interface Cursor {
  v: unknown;
  id: string;
  s: string;
  q: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.id !== 'string' || typeof c.s !== 'string' || typeof c.q !== 'string') throw new Error('shape');
    return c;
  } catch {
    throw badRequest('Invalid cursor');
  }
}

export class EntityStore {
  readonly db: Db;
  readonly appId: string;
  readonly schemas: Map<string, EntitySchema>;
  private readonly strict: boolean;
  private readonly now: () => Date;

  constructor(o: StoreOptions) {
    this.db = o.db;
    this.appId = o.appId;
    this.schemas = o.schemas;
    this.strict = o.strictEntities ?? false;
    this.now = o.now ?? (() => new Date());
  }

  schema(entity: string): EntitySchema | undefined {
    if (!ENTITY_NAME.test(entity)) throw badRequest('Invalid entity name');
    const s = this.schemas.get(entity);
    if (!s && this.strict) throw notFound(`Entity ${entity} not found`);
    return s;
  }

  private rules(entity: string) {
    return this.schema(entity)?.rls ?? {};
  }

  decide(entity: string, op: Op, caller: Caller): Decision {
    return decide(this.rules(entity), op, caller);
  }

  // ---- field-level security -------------------------------------------------

  /** Drops fields the caller may not read. */
  project(entity: string, record: Doc, caller: Caller, fields?: string[]): Doc {
    const schema = this.schemas.get(entity);
    let out: Doc = record;
    if (schema && caller.kind !== 'service') {
      out = { ...record };
      for (const [name, prop] of Object.entries(schema.properties)) {
        if (!prop.rls?.read || !(name in out)) continue;
        if (!allowsRecord(fieldDecision(prop.rls, 'read', caller), record)) delete out[name];
      }
    }
    if (fields && fields.length) {
      const picked: Doc = { id: out.id };
      for (const f of fields) if (f in out) picked[f] = out[f];
      out = picked;
    }
    return out;
  }

  /** Rejects writes to fields the caller may not set. `before` is the stored record (update) or the new record's server fields (create). */
  private checkFieldWrites(entity: string, op: 'create' | 'update', changed: Doc, before: Doc, caller: Caller): void {
    const schema = this.schemas.get(entity);
    if (!schema || caller.kind === 'service') return;
    for (const [name, value] of Object.entries(changed)) {
      const prop = schema.properties[name];
      if (!prop?.rls) continue;
      if (op === 'update' && JSON.stringify(before[name]) === JSON.stringify(value)) continue; // only changed fields
      if (!allowsRecord(fieldDecision(prop.rls, op, caller), before)) throw forbidden(`Permission denied for field ${name}`);
    }
  }

  /**
   * Filtering or sorting on a field the caller cannot read would reveal its values
   * one query at a time, so those queries are refused.
   */
  private guardFields(entity: string, caller: Caller, q: unknown, sort?: string): void {
    const schema = this.schemas.get(entity);
    if (!schema || caller.kind === 'service') return;
    const used = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        if (k.startsWith('$')) walk(x);
        else used.add(k.split('.')[0]!);
      }
    };
    walk(q);
    for (const k of (sort ?? '').split(',')) if (k.trim()) used.add(k.trim().replace(/^[-+]/, '').split('.')[0]!);
    for (const f of used) {
      const rules = schema.properties[f]?.rls;
      if (rules?.read && fieldDecision(rules, 'read', caller).kind !== 'allow') throw forbidden(`Permission denied for field ${f}`);
    }
  }

  // ---- reads ----------------------------------------------------------------

  private whereFor(entity: string, filter: unknown, d: Decision, p: Params): string {
    const app = p.add(this.appId);
    const ent = p.add(entity);
    return `r.app_id = ${app} AND r.entity = ${ent} AND ${compileFilter(filter, p)} AND ${ruleSql(d, p)}`;
  }

  /** list(sort, limit, skip, fields) / filter(query, …): the array form. */
  async listArray(entity: string, caller: Caller, o: { q?: unknown; sort?: string; limit?: unknown; skip?: unknown; fields?: string[] }): Promise<Doc[]> {
    const d = this.decide(entity, 'read', caller);
    if (d.kind === 'deny') return [];
    this.guardFields(entity, caller, o.q, o.sort);
    const p = new Params();
    const where = this.whereFor(entity, o.q, d, p);
    const order = orderBy(parseSort(o.sort), p);
    const limit = clampInt(o.limit, LIMITS.arrayDefault, LIMITS.arrayMax, 'limit') || LIMITS.arrayDefault;
    const skip = clampInt(o.skip, 0, Number.MAX_SAFE_INTEGER, 'skip');
    const res = await this.db.query<{ data: Doc }>(
      `SELECT r.data FROM b44_records r WHERE ${where} ORDER BY ${order} LIMIT ${p.add(limit)} OFFSET ${p.add(skip)}`,
      p.values,
    );
    return res.rows.map((r) => this.project(entity, r.data, caller, o.fields));
  }

  /** v2/list: one keyset page of records, or of one field's distinct values. */
  async listPage(
    entity: string,
    caller: Caller,
    o: { q?: unknown; sort?: string; limit?: unknown; cursor?: string; fields?: string[]; distinct?: string },
  ): Promise<{ items: unknown[]; next_cursor: string | null; has_more: boolean }> {
    const d = this.decide(entity, 'read', caller);
    if (d.kind === 'deny') return { items: [], next_cursor: null, has_more: false };
    this.guardFields(entity, caller, o.q, o.sort);
    const limit = clampInt(o.limit, LIMITS.pageDefault, LIMITS.pageMax, 'limit') || LIMITS.pageDefault;
    const qKey = JSON.stringify(o.q ?? null);
    if (o.distinct !== undefined) return this.distinctPage(entity, caller, d, o.distinct, o.q, limit, o.cursor, qKey);

    const sortKeys = parseSort(o.sort);
    if (sortKeys.length !== 1) throw badRequest('Cursor pages take one sort field');
    const key = sortKeys[0]!;
    const sortStr = `${key.desc ? '-' : ''}${key.field}`;
    const p = new Params();
    let where = this.whereFor(entity, o.q, d, p);
    const k = `NULLIF(r.data #> ${p.path(key.field)}, 'null'::jsonb)`;
    if (o.cursor) {
      const c = decodeCursor(o.cursor);
      if (c.s !== sortStr || c.q !== qKey) throw badRequest('Cursor does not match this query or sort');
      const id = p.add(c.id);
      const gt = key.desc ? '<' : '>';
      if (c.v === null || c.v === undefined) {
        where += ` AND (${k} IS NULL AND r.id ${gt} ${id})`;
      } else {
        const v = p.json(c.v);
        where += ` AND ((${k} ${gt} ${v}) OR (${k} = ${v} AND r.id ${gt} ${id}) OR ${k} IS NULL)`;
      }
    }
    const order = orderBy(sortKeys, p);
    const res = await this.db.query<{ data: Doc; k: unknown }>(
      `SELECT r.data, ${k} AS k FROM b44_records r WHERE ${where} ORDER BY ${order} LIMIT ${p.add(limit + 1)}`,
      p.values,
    );
    const rows = res.rows.slice(0, limit);
    const has_more = res.rows.length > limit;
    const last = rows[rows.length - 1];
    return {
      items: rows.map((r) => this.project(entity, r.data, caller, o.fields)),
      next_cursor: has_more && last ? encodeCursor({ v: last.k ?? null, id: String(last.data.id), s: sortStr, q: qKey }) : null,
      has_more,
    };
  }

  private async distinctPage(entity: string, caller: Caller, d: Decision, field: string, q: unknown, limit: number, cursor: string | undefined, qKey: string) {
    splitPath(field);
    // a field the caller cannot read has no distinct values for them
    const prop = this.schemas.get(entity)?.properties[field];
    if (prop?.rls?.read && caller.kind !== 'service' && fieldDecision(prop.rls, 'read', caller).kind !== 'allow') {
      return { items: [], next_cursor: null, has_more: false };
    }
    const p = new Params();
    const where = this.whereFor(entity, q, d, p);
    const path = p.path(field);
    // arrays count each element once (SDK docs: "Each tag counts once, not each array")
    let sql = `SELECT DISTINCT v FROM (
        SELECT CASE WHEN jsonb_typeof(r.data #> ${path}) = 'array' THEN e.x ELSE r.data #> ${path} END AS v
        FROM b44_records r LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data #> ${path}) = 'array' THEN r.data #> ${path} ELSE '[]'::jsonb END) AS e(x) ON true
        WHERE ${where} AND r.data #> ${path} IS NOT NULL AND r.data #> ${path} <> 'null'::jsonb
      ) t WHERE v IS NOT NULL`;
    if (cursor) {
      const c = decodeCursor(cursor);
      if (c.s !== `distinct:${field}` || c.q !== qKey) throw badRequest('Cursor does not match this query');
      sql += ` AND v > ${p.json(c.v)}`;
    }
    sql += ` ORDER BY v LIMIT ${p.add(limit + 1)}`;
    const res = await this.db.query<{ v: unknown }>(sql, p.values);
    const items = res.rows.slice(0, limit).map((r) => r.v);
    const has_more = res.rows.length > limit;
    return {
      items,
      next_cursor: has_more ? encodeCursor({ v: items[items.length - 1], id: '', s: `distinct:${field}`, q: qKey }) : null,
      has_more,
    };
  }

  async get(entity: string, id: string, caller: Caller): Promise<Doc> {
    const d = this.decide(entity, 'read', caller);
    if (d.kind === 'deny') throw notFound(`${entity} ${id} not found`);
    const p = new Params();
    const where = this.whereFor(entity, undefined, d, p);
    const res = await this.db.query<{ data: Doc }>(`SELECT r.data FROM b44_records r WHERE ${where} AND r.id = ${p.add(id)}`, p.values);
    const row = res.rows[0];
    if (!row) throw notFound(`${entity} ${id} not found`);
    return this.project(entity, row.data, caller);
  }

  async count(entity: string, caller: Caller, q: unknown): Promise<number> {
    const d = this.decide(entity, 'read', caller);
    if (d.kind === 'deny') return 0;
    this.guardFields(entity, caller, q);
    const p = new Params();
    const res = await this.db.query<{ n: string }>(`SELECT count(*) AS n FROM b44_records r WHERE ${this.whereFor(entity, q, d, p)}`, p.values);
    return Number(res.rows[0]?.n ?? 0);
  }

  async aggregate(entity: string, caller: Caller, spec: AggregateSpec): Promise<{ rows: Doc[]; truncated: boolean }> {
    const d = this.decide(entity, 'read', caller);
    if (d.kind === 'deny') return { rows: [], truncated: false };
    // grouping by or measuring a field the caller cannot read would leak it
    const schema = this.schemas.get(entity);
    if (schema && caller.kind !== 'service') {
      const named = [spec.groupBy, spec.sum, spec.avg, spec.min, spec.max, spec.countDistinct, spec.dateBucket?.field].flat().filter(Boolean) as string[];
      for (const f of named) {
        const rules = schema.properties[f]?.rls;
        if (rules?.read && fieldDecision(rules, 'read', caller).kind !== 'allow') throw forbidden(`Permission denied for field ${f}`);
      }
    }
    this.guardFields(entity, caller, spec.query, spec.sort);
    const p = new Params();
    const where = this.whereFor(entity, spec.query, d, p);
    const { sql, limit } = aggregateSql(spec, where, p, LIMITS.aggregateRows);
    const res = await this.db.query<{ row: Doc }>(sql, p.values);
    return { rows: res.rows.slice(0, limit).map((r) => r.row), truncated: res.rows.length > limit };
  }

  // ---- writes ---------------------------------------------------------------

  private stamp(): string {
    return this.now().toISOString();
  }

  private buildNew(entity: string, input: unknown, caller: Caller): { record: Doc; data: Doc } {
    const data = validateInput(this.schema(entity), input, 'create');
    const user = actingUser(caller);
    const ts = this.stamp();
    const base: Doc = {
      id: newId(this.now().getTime()),
      created_date: ts,
      updated_date: ts,
      created_by: user?.email ?? null,
      created_by_id: user?.id ?? null,
      is_sample: false,
    };
    // create rules are checked before submitted values are applied (Base44 docs)
    this.checkFieldWrites(entity, 'create', data, base, caller);
    const record = { ...data, ...base };
    const d = this.decide(entity, 'create', caller);
    if (!allowsRecord(d, record)) throw forbidden(`Permission denied to create ${entity}`);
    return { record, data };
  }

  private async insert(db: Db, entity: string, record: Doc): Promise<void> {
    await db.query(`INSERT INTO b44_records (app_id, entity, id, data) VALUES ($1, $2, $3, $4::jsonb)`, [
      this.appId,
      entity,
      record.id,
      JSON.stringify(record),
    ]);
  }

  async create(entity: string, input: unknown, caller: Caller): Promise<Doc> {
    const { record } = this.buildNew(entity, input, caller);
    await this.insert(this.db, entity, record);
    return this.project(entity, record, caller);
  }

  async bulkCreate(entity: string, input: unknown, caller: Caller): Promise<Doc[]> {
    if (!Array.isArray(input)) throw badRequest('bulkCreate needs an array');
    if (input.length > LIMITS.batch) throw badRequest(`At most ${LIMITS.batch} records per request`);
    const records = input.map((x) => this.buildNew(entity, x, caller).record);
    await this.db.tx(async (db) => {
      for (const r of records) await this.insert(db, entity, r);
    });
    return records.map((r) => this.project(entity, r, caller));
  }

  /** Locks and loads one record for writing; 404 if missing or unreadable, 403 if the op rule refuses it. */
  private async loadForWrite(db: Db, entity: string, id: string, op: 'update' | 'delete', caller: Caller): Promise<Doc> {
    const res = await db.query<{ data: Doc }>(
      `SELECT data FROM b44_records WHERE app_id = $1 AND entity = $2 AND id = $3 FOR UPDATE`,
      [this.appId, entity, id],
    );
    const record = res.rows[0]?.data;
    if (!record) throw notFound(`${entity} ${id} not found`);
    if (!allowsRecord(this.decide(entity, op, caller), record)) {
      if (!allowsRecord(this.decide(entity, 'read', caller), record)) throw notFound(`${entity} ${id} not found`);
      throw forbidden(`Permission denied to ${op} ${entity} ${id}`);
    }
    return record;
  }

  private async writeRecord(db: Db, entity: string, record: Doc): Promise<void> {
    await db.query(`UPDATE b44_records SET data = $4::jsonb WHERE app_id = $1 AND entity = $2 AND id = $3`, [
      this.appId,
      entity,
      record.id,
      JSON.stringify(record),
    ]);
  }

  private async updateOne(db: Db, entity: string, id: string, input: unknown, caller: Caller): Promise<Doc> {
    const before = await this.loadForWrite(db, entity, id, 'update', caller);
    const patch = validateInput(this.schema(entity), input, 'update');
    this.checkFieldWrites(entity, 'update', patch, before, caller);
    const after = { ...before, ...patch, updated_date: this.stamp() };
    await this.writeRecord(db, entity, after);
    return after;
  }

  async update(entity: string, id: string, input: unknown, caller: Caller): Promise<Doc> {
    const after = await this.db.tx((db) => this.updateOne(db, entity, id, input, caller));
    return this.project(entity, after, caller);
  }

  async bulkUpdate(entity: string, input: unknown, caller: Caller): Promise<Doc[]> {
    if (!Array.isArray(input)) throw badRequest('bulkUpdate needs an array');
    if (input.length > LIMITS.batch) throw badRequest(`At most ${LIMITS.batch} records per request`);
    const out: Doc[] = [];
    // Each record is written on its own (SDK docs: not a transaction).
    for (const item of input) {
      if (!item || typeof item !== 'object' || typeof (item as Doc).id !== 'string') throw badRequest('Each item needs an id');
      const { id, ...rest } = item as Doc;
      out.push(await this.db.tx((db) => this.updateOne(db, entity, id as string, rest, caller)));
    }
    return out.map((r) => this.project(entity, r, caller));
  }

  async delete(entity: string, id: string, caller: Caller): Promise<{ success: boolean }> {
    await this.db.tx(async (db) => {
      await this.loadForWrite(db, entity, id, 'delete', caller);
      await db.query(`DELETE FROM b44_records WHERE app_id = $1 AND entity = $2 AND id = $3`, [this.appId, entity, id]);
    });
    return { success: true };
  }

  async deleteMany(entity: string, q: unknown, caller: Caller): Promise<{ success: boolean; deleted: number }> {
    if (q === undefined || q === null) throw badRequest('deleteMany needs a query');
    const d = this.decide(entity, 'delete', caller);
    if (d.kind === 'deny') return { success: true, deleted: 0 };
    this.guardFields(entity, caller, q);
    const p = new Params();
    const res = await this.db.query(`DELETE FROM b44_records r WHERE ${this.whereFor(entity, q, d, p)}`, p.values);
    return { success: true, deleted: res.rowCount };
  }

  async updateMany(entity: string, q: unknown, update: unknown, caller: Caller): Promise<{ success: boolean; updated: number; has_more: boolean }> {
    const ops = validateUpdate(update);
    const d = this.decide(entity, 'update', caller);
    if (d.kind === 'deny') return { success: true, updated: 0, has_more: false };
    this.guardFields(entity, caller, q);
    const schema = this.schema(entity);
    return this.db.tx(async (db) => {
      const p = new Params();
      const res = await db.query<{ data: Doc }>(
        `SELECT r.data FROM b44_records r WHERE ${this.whereFor(entity, q, d, p)} ORDER BY r.id LIMIT ${LIMITS.batch + 1} FOR UPDATE`,
        p.values,
      );
      const batch = res.rows.slice(0, LIMITS.batch);
      const ts = this.stamp();
      for (const { data: before } of batch) {
        const after = applyUpdate(before, ops, ts);
        const changed: Doc = {};
        for (const [k, v] of Object.entries(stripSystem(after))) if (JSON.stringify(before[k]) !== JSON.stringify(v)) changed[k] = v;
        for (const k of Object.keys(before)) if (!(k in after)) changed[k] = null;
        validateInput(schema, changed, 'update');
        this.checkFieldWrites(entity, 'update', changed, before, caller);
        after.updated_date = ts;
        await this.writeRecord(db, entity, after);
      }
      return { success: true, updated: batch.length, has_more: res.rows.length > LIMITS.batch };
    });
  }

  async upsert(entity: string, records: unknown, key: unknown, caller: Caller): Promise<{ created: number; updated: number; records: Doc[] }> {
    if (!Array.isArray(records)) throw badRequest('upsert needs an array of records');
    if (records.length > LIMITS.batch) throw badRequest(`At most ${LIMITS.batch} records per request`);
    const keys = (Array.isArray(key) ? key : [key]).filter((k): k is string => typeof k === 'string');
    if (keys.length === 0) throw badRequest('upsert needs options.key');
    keys.forEach((k) => splitPath(k));
    // when two records share a key, the last one wins
    const byKey = new Map<string, Doc>();
    for (const r of records) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw badRequest('Each record must be an object');
      const vals = keys.map((k) => (r as Doc)[k]);
      if (vals.some((v) => v === undefined || (typeof v === 'object' && v !== null))) throw badRequest(`Each record needs a scalar value for ${keys.join(', ')}`);
      const id = JSON.stringify(vals);
      byKey.set(id, { ...(byKey.get(id) ?? {}), ...(r as Doc) });
    }
    let created = 0;
    let updated = 0;
    const out: Doc[] = [];
    const readD = this.decide(entity, 'read', caller);
    for (const r of byKey.values()) {
      const match = Object.fromEntries(keys.map((k) => [k, { $eq: r[k] }]));
      const doc = await this.db.tx(async (db) => {
        const p = new Params();
        const found = await db.query<{ data: Doc }>(
          `SELECT r.data FROM b44_records r WHERE ${this.whereFor(entity, match, readD, p)} ORDER BY r.id LIMIT 1 FOR UPDATE`,
          p.values,
        );
        const existing = found.rows[0]?.data;
        if (existing) {
          updated++;
          return this.updateOne(db, entity, String(existing.id), r, caller);
        }
        created++;
        const { record } = this.buildNew(entity, r, caller);
        await this.insert(db, entity, record);
        return record;
      });
      out.push(doc);
    }
    return { created, updated, records: out.map((d) => this.project(entity, d, caller)) };
  }

  /** Inserts already-built records as they are (CSV import, migration). Service use only. */
  async importRaw(entity: string, rows: Doc[]): Promise<number> {
    this.schema(entity);
    await this.db.tx(async (db) => {
      for (const r of rows) {
        await db.query(
          `INSERT INTO b44_records (app_id, entity, id, data) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (app_id, entity, id) DO UPDATE SET data = EXCLUDED.data`,
          [this.appId, entity, r.id, JSON.stringify(r)],
        );
      }
    });
    return rows.length;
  }
}
