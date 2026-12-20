import * as fc from 'fast-check';
import { Query } from 'mingo';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.ts';
import { compileFilter } from '../src/query/filter.ts';
import { Params, QueryError } from '../src/query/params.ts';
import { freshDb } from './db.ts';

let db: Db;
beforeAll(async () => {
  db = await freshDb();
});
afterAll(() => db.close());

/** Runs a filter against an inline set of documents and returns the matching ids. */
async function run(docs: Record<string, unknown>[], filter: unknown): Promise<string[]> {
  const p = new Params();
  const rows = p.json(docs.map((d, i) => ({ ...d, id: String(i) })));
  const where = compileFilter(filter, p);
  const sql = `SELECT r.data->>'id' AS id FROM jsonb_array_elements(${rows}) AS r(data) WHERE ${where} ORDER BY (r.data->>'id')::int`;
  const res = await db.query<{ id: string }>(sql, p.values);
  return res.rows.map((r) => r.id);
}

function oracle(docs: Record<string, unknown>[], filter: Record<string, unknown>): string[] {
  const q = new Query(filter);
  return docs.map((d, i) => ({ ...d, id: String(i) })).filter((d) => q.test(d)).map((d) => d.id);
}

const DOCS = [
  { title: 'Buy milk', done: false, priority: 2, tags: ['home', 'shop'], due: '2026-12-01', owner: { name: 'ann' } },
  { title: 'Write report', done: true, priority: 5, tags: ['work'], due: '2026-12-20', owner: { name: 'bob' } },
  { title: 'call mom', done: false, priority: null, tags: [], owner: { name: 'ann' } },
  { title: 'Fix bike', priority: '3', tags: ['home'] },
];

describe('filter compiler (hand-written cases)', () => {
  const cases: [string, unknown, string[]][] = [
    ['plain equality', { done: false }, ['0', '2']],
    ['array contains', { tags: 'home' }, ['0', '3']],
    ['null matches missing and null', { priority: null }, ['2']],
    ['missing field via null', { done: null }, ['3']],
    ['$ne includes missing', { done: { $ne: true } }, ['0', '2', '3']],
    ['$gt is type bracketed', { priority: { $gt: 1 } }, ['0', '1']],
    ['$gte strings (dates)', { due: { $gte: '2026-12-10' } }, ['1']],
    ['$in', { priority: { $in: [2, 5] } }, ['0', '1']],
    ['$nin includes missing', { done: { $nin: [true] } }, ['0', '2', '3']],
    ['$exists true', { due: { $exists: true } }, ['0', '1']],
    ['$exists false', { done: { $exists: false } }, ['3']],
    ['$regex with i', { title: { $regex: '^b', $options: 'i' } }, ['0']],
    ['$all', { tags: { $all: ['home', 'shop'] } }, ['0']],
    ['$size', { tags: { $size: 0 } }, ['2']],
    ['$not', { priority: { $not: { $gt: 2 } } }, ['0', '2', '3']],
    ['dotted path', { 'owner.name': 'ann' }, ['0', '2']],
    ['$or', { $or: [{ done: true }, { tags: 'home' }] }, ['0', '1', '3']],
    ['$and', { $and: [{ done: false }, { 'owner.name': 'ann' }] }, ['0', '2']],
    ['$nor', { $nor: [{ done: true }, { tags: 'shop' }] }, ['2', '3']],
    ['empty filter', {}, ['0', '1', '2', '3']],
  ];
  for (const [name, filter, expected] of cases) {
    it(name, async () => {
      expect(await run(DOCS, filter)).toEqual(expected);
      expect(oracle(DOCS, filter as Record<string, unknown>)).toEqual(expected);
    });
  }

  it('rejects unknown operators and bad field names', () => {
    expect(() => compileFilter({ a: { $where: 'x' } }, new Params())).toThrow(QueryError);
    expect(() => compileFilter({ $where: 'x' }, new Params())).toThrow(QueryError);
    expect(() => compileFilter({ "a'); drop table x;--": 1 }, new Params())).toThrow(QueryError);
    expect(() => compileFilter({ a: { $gt: 1, b: 2 } }, new Params())).toThrow(QueryError);
  });

  it('never splices values into SQL', () => {
    const p = new Params();
    const sql = compileFilter({ title: "x' OR 1=1 --", n: { $regex: "'; select 1" } }, p);
    expect(sql).not.toContain("OR 1=1");
    expect(sql).not.toContain('select 1');
  });
});

// Differential test: random documents and filters, Postgres result must equal mingo's.
const scalar = fc.oneof(
  fc.integer({ min: -3, max: 3 }),
  fc.constantFrom('a', 'b', 'c', 'ab', 'ba'),
  fc.boolean(),
  fc.constant(null),
);
const value = fc.oneof({ weight: 3, arbitrary: scalar }, { weight: 1, arbitrary: fc.array(scalar, { maxLength: 3 }) });
const doc = fc.record({ a: value, b: value, c: value }, { requiredKeys: [] });
const field = fc.constantFrom('a', 'b', 'c');
const leaf = fc.oneof(
  fc.tuple(field, scalar).map(([f, v]) => ({ [f]: v })),
  fc.tuple(field, fc.constantFrom('$eq', '$ne'), scalar).map(([f, o, v]) => ({ [f]: { [o]: v } })),
  fc.tuple(field, fc.constantFrom('$gt', '$gte', '$lt', '$lte'), fc.oneof(fc.integer({ min: -3, max: 3 }), fc.constantFrom('a', 'b', 'ab')))
    .map(([f, o, v]) => ({ [f]: { [o]: v } })),
  fc.tuple(field, fc.constantFrom('$in', '$nin'), fc.array(scalar, { minLength: 1, maxLength: 3 })).map(([f, o, v]) => ({ [f]: { [o]: v } })),
  fc.tuple(field, fc.boolean()).map(([f, v]) => ({ [f]: { $exists: v } })),
  fc.tuple(field, fc.integer({ min: 0, max: 3 })).map(([f, v]) => ({ [f]: { $size: v } })),
  fc.tuple(field, fc.constantFrom('^a', 'b$', 'A')).map(([f, v]) => ({ [f]: { $regex: v, $options: 'i' } })),
);
const filterArb = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    leaf,
    fc.tuple(fc.constantFrom('$and', '$or', '$nor'), fc.array(tie('node'), { minLength: 1, maxLength: 3 })).map(([op, xs]) => ({ [op]: xs })),
  ),
})).node as fc.Arbitrary<Record<string, unknown>>;

describe('filter compiler vs mingo (MongoDB semantics oracle)', () => {
  it('agrees on 400 random filters', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(doc, { minLength: 1, maxLength: 8 }), filterArb, async (docs, filter) => {
        expect(await run(docs, filter)).toEqual(oracle(docs, filter));
      }),
      { numRuns: 400, seed: 20261220 },
    );
  });
});
