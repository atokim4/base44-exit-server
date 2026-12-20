/**
 * Entity schemas as Base44 stores them: one JSON(C) file per entity with
 * { name, type: "object", properties, required, rls }. Properties may carry field-level "rls".
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { badRequest } from '../http/errors.ts';

export type Rule = boolean | Record<string, unknown>;

export interface EntityRules {
  create?: Rule;
  read?: Rule;
  update?: Rule;
  delete?: Rule;
  /** legacy: applies to update and delete when those are missing */
  write?: Rule;
}

export interface FieldRules {
  create?: Rule;
  read?: Rule;
  update?: Rule;
  write?: Rule;
}

export interface PropertySchema {
  type?: string | string[];
  enum?: unknown[];
  format?: string;
  default?: unknown;
  items?: PropertySchema;
  properties?: Record<string, PropertySchema>;
  rls?: FieldRules;
  [k: string]: unknown;
}

export interface EntitySchema {
  name: string;
  properties: Record<string, PropertySchema>;
  required: string[];
  rls: EntityRules;
}

/** Fields the server owns; clients cannot set them. */
export const SYSTEM_FIELDS = ['id', 'created_date', 'updated_date', 'created_by', 'created_by_id', 'is_sample'] as const;
const SYSTEM = new Set<string>(SYSTEM_FIELDS);
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ENTITY_KEYS = new Set(['create', 'read', 'update', 'delete', 'write']);
const FIELD_KEYS = new Set(['create', 'read', 'update', 'write']);

/** JSONC: strip // and /* *\/ comments and trailing commas, leaving strings alone. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function normalizeSchema(raw: unknown, fallbackName: string): EntitySchema {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${fallbackName}: schema must be an object`);
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' && r.name ? r.name : fallbackName;
  if (!NAME.test(name)) throw new Error(`Invalid entity name ${JSON.stringify(name)}`);
  const properties = (r.properties ?? {}) as Record<string, PropertySchema>;
  if (typeof properties !== 'object' || Array.isArray(properties)) throw new Error(`${name}: properties must be an object`);
  const rls = (r.rls ?? {}) as EntityRules;
  for (const k of Object.keys(rls)) if (!ENTITY_KEYS.has(k)) throw new Error(`${name}: unknown rls key "${k}"`);
  for (const [field, prop] of Object.entries(properties)) {
    for (const k of Object.keys(prop.rls ?? {})) {
      if (!FIELD_KEYS.has(k)) throw new Error(`${name}.${field}: unknown field rls key "${k}"`);
    }
  }
  const required = Array.isArray(r.required) ? r.required.filter((x): x is string => typeof x === 'string') : [];
  return { name, properties, required, rls };
}

/** Loads every *.json / *.jsonc file in a directory (Base44 exports keep them in entities/). */
export function loadSchemas(dir: string): Map<string, EntitySchema> {
  const out = new Map<string, EntitySchema>();
  for (const file of readdirSync(dir).sort()) {
    const ext = extname(file);
    if (ext !== '.json' && ext !== '.jsonc') continue;
    const full = join(dir, file);
    if (!statSync(full).isFile()) continue;
    const schema = normalizeSchema(parseJsonc(readFileSync(full, 'utf8')), basename(file, ext));
    out.set(schema.name, schema);
  }
  return out;
}

function typeOk(type: string, v: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'array':
      return Array.isArray(v);
    case 'object':
      return typeof v === 'object' && v !== null && !Array.isArray(v);
    case 'null':
      return v === null;
    default:
      return true; // unknown types (e.g. Base44 "reference") are not enforced
  }
}

function checkValue(path: string, prop: PropertySchema, v: unknown): void {
  if (v === null) return; // clearing a field is allowed
  const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
  if (types.length && !types.some((t) => typeOk(t, v))) throw badRequest(`${path} must be of type ${types.join(' | ')}`);
  if (prop.enum && !prop.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) {
    throw badRequest(`${path} must be one of ${prop.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (Array.isArray(v) && prop.items) v.forEach((x, i) => checkValue(`${path}[${i}]`, prop.items!, x));
}

/** Removes server-owned fields from client input. */
export function stripSystem(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (!SYSTEM.has(k)) out[k] = v;
  return out;
}

/**
 * Validates client input against the schema. Fields not in the schema are kept
 * (Base44 apps often write ad-hoc fields), typed fields are checked, defaults and
 * required are applied on create only.
 */
export function validateInput(schema: EntitySchema | undefined, input: unknown, mode: 'create' | 'update'): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw badRequest('Record must be a JSON object');
  const data = stripSystem(input as Record<string, unknown>);
  if (!schema) return data;
  for (const [k, v] of Object.entries(data)) {
    const prop = schema.properties[k];
    if (prop) checkValue(k, prop, v);
  }
  if (mode === 'create') {
    for (const [k, prop] of Object.entries(schema.properties)) {
      if (data[k] === undefined && prop.default !== undefined) data[k] = structuredClone(prop.default);
    }
    for (const k of schema.required) {
      if (data[k] === undefined || data[k] === null || data[k] === '') throw badRequest(`${k} is required`);
    }
  }
  return data;
}
