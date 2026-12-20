/**
 * MongoDB update operators for updateMany(), the set the SDK documents:
 * $set $rename $unset $inc $mul $min $max $currentDate $addToSet $push $pull.
 * Each field may appear in only one operator per call.
 */
import { Query } from 'mingo';
import { badRequest } from '../http/errors.ts';
import { splitPath } from '../query/params.ts';
import { SYSTEM_FIELDS } from './schema.ts';

type Doc = Record<string, unknown>;
const OPS = new Set(['$set', '$rename', '$unset', '$inc', '$mul', '$min', '$max', '$currentDate', '$addToSet', '$push', '$pull']);
const SYSTEM = new Set<string>(SYSTEM_FIELDS);

export function validateUpdate(update: unknown): Record<string, Doc> {
  if (typeof update !== 'object' || update === null || Array.isArray(update)) throw badRequest('Update must be an object of operators');
  const seen = new Set<string>();
  const out: Record<string, Doc> = {};
  for (const [op, fields] of Object.entries(update)) {
    if (!OPS.has(op)) throw badRequest(`Unsupported update operator ${op}`);
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw badRequest(`${op} needs an object`);
    for (const [field, v] of Object.entries(fields)) {
      splitPath(field);
      const root = field.split('.')[0]!;
      if (SYSTEM.has(root)) throw badRequest(`${field} is managed by the server`);
      if (op === '$rename') {
        if (typeof v !== 'string') throw badRequest('$rename target must be a string');
        splitPath(v);
        if (SYSTEM.has(v.split('.')[0]!)) throw badRequest(`${v} is managed by the server`);
        if (seen.has(v)) throw badRequest(`${v} appears in more than one operator`);
        seen.add(v);
      }
      if (seen.has(field)) throw badRequest(`${field} appears in more than one operator`);
      seen.add(field);
      if ((op === '$inc' || op === '$mul') && typeof v !== 'number') throw badRequest(`${op} needs numbers`);
    }
    out[op] = fields as Doc;
  }
  if (Object.keys(out).length === 0) throw badRequest('Update has no operators');
  return out;
}

function parentOf(doc: Doc, path: string, create: boolean): [Doc | undefined, string] {
  const parts = path.split('.');
  const last = parts.pop()!;
  let cur: Doc | undefined = doc;
  for (const p of parts) {
    if (!cur) break;
    let next: unknown = cur[p];
    if (next === undefined && create) {
      next = {};
      cur[p] = next;
    }
    cur = next && typeof next === 'object' && !Array.isArray(next) ? (next as Doc) : undefined;
  }
  return [cur, last];
}

function getPath(doc: Doc, path: string): unknown {
  const [parent, key] = parentOf(doc, path, false);
  return parent?.[key];
}

function setPath(doc: Doc, path: string, v: unknown): void {
  const [parent, key] = parentOf(doc, path, true);
  if (!parent) throw badRequest(`Cannot set ${path}: a parent is not an object`);
  parent[key] = v;
}

function unsetPath(doc: Doc, path: string): void {
  const [parent, key] = parentOf(doc, path, false);
  if (parent) delete parent[key];
}

function arrayAt(doc: Doc, field: string, op: string): unknown[] {
  const cur = getPath(doc, field);
  if (cur === undefined || cur === null) return [];
  if (!Array.isArray(cur)) throw badRequest(`${op} needs ${field} to be an array`);
  return [...cur];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Applies validated operators to a copy of the record. */
export function applyUpdate(record: Doc, ops: Record<string, Doc>, now: string): Doc {
  const doc = structuredClone(record);
  for (const [op, fields] of Object.entries(ops)) {
    for (const [field, v] of Object.entries(fields)) {
      const cur = getPath(doc, field);
      switch (op) {
        case '$set':
          setPath(doc, field, structuredClone(v));
          break;
        case '$unset':
          unsetPath(doc, field);
          break;
        case '$rename':
          if (cur !== undefined) {
            unsetPath(doc, field);
            setPath(doc, v as string, cur);
          }
          break;
        case '$inc':
        case '$mul': {
          if (cur !== undefined && cur !== null && typeof cur !== 'number') throw badRequest(`${op} needs ${field} to be a number`);
          const base = typeof cur === 'number' ? cur : 0;
          setPath(doc, field, op === '$inc' ? base + (v as number) : base * (v as number));
          break;
        }
        case '$min':
        case '$max':
          if (cur === undefined || cur === null || (op === '$min' ? (v as never) < (cur as never) : (v as never) > (cur as never))) {
            setPath(doc, field, v);
          }
          break;
        case '$currentDate':
          setPath(doc, field, now);
          break;
        case '$push':
        case '$addToSet': {
          const arr = arrayAt(doc, field, op);
          const each = v && typeof v === 'object' && !Array.isArray(v) && '$each' in (v as Doc) ? (v as Doc).$each : [v];
          if (!Array.isArray(each)) throw badRequest('$each needs an array');
          for (const item of each) if (op === '$push' || !arr.some((x) => same(x, item))) arr.push(structuredClone(item));
          setPath(doc, field, arr);
          break;
        }
        case '$pull': {
          const arr = arrayAt(doc, field, op);
          const isCond = v && typeof v === 'object' && !Array.isArray(v);
          const test = isCond
            ? Object.keys(v as Doc).every((k) => k.startsWith('$'))
              ? (x: unknown) => new Query({ v: v as Doc }).test({ v: x })
              : (x: unknown) => new Query(v as Doc).test(x as Doc)
            : (x: unknown) => same(x, v);
          setPath(doc, field, arr.filter((x) => !test(x)));
          break;
        }
      }
    }
  }
  return doc;
}
