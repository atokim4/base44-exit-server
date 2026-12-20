/**
 * Base44 row-level security (docs: developers/backend/resources/entities/security):
 *  - rule = true | false | condition object
 *  - record fields: id, created_by_id, created_date, updated_date, data.<custom field>
 *    (records are flat here, so "data.status" becomes "status")
 *  - templates {{user.id}} {{user.email}} {{user.role}} {{user.data.x}}
 *  - user_condition: checked against the caller (email, id, role, data.*)
 *  - $or $and $nor combine conditions; a condition that needs a user blocks anonymous callers
 *  - defaults: create/read allowed; update/delete fall back to legacy write, then read, then allowed
 * A rule resolves to allow, deny, or a filter in the SDK query language, so the same
 * compiler enforces it in SQL for reads, writes and bulk operations.
 */
import { Query } from 'mingo';
import type { Caller, UserRecord } from '../context.ts';
import { actingUser } from '../context.ts';
import type { EntityRules, Rule } from './schema.ts';

export type Op = 'create' | 'read' | 'update' | 'delete';
export type Decision = { kind: 'allow' } | { kind: 'deny' } | { kind: 'filter'; filter: Record<string, unknown> };

const ALLOW: Decision = { kind: 'allow' };
const DENY: Decision = { kind: 'deny' };
/** A filter that matches nothing / everything, usable inside $or/$and. */
const NEVER = { id: { $in: [] } };
const ALWAYS = {};

class NeedsUser extends Error {}
/** A template pointing at a user field the caller does not have: that condition matches nothing. */
class MissingValue extends Error {}

export function ruleFor(rules: EntityRules, op: Op): Rule {
  switch (op) {
    case 'create':
      return rules.create ?? true;
    case 'read':
      return rules.read ?? true;
    case 'update':
      return rules.update ?? rules.write ?? rules.read ?? true;
    case 'delete':
      return rules.delete ?? rules.write ?? rules.read ?? true;
  }
}

export function decide(rules: EntityRules, op: Op, caller: Caller): Decision {
  if (caller.kind === 'service') return ALLOW;
  return resolveRule(ruleFor(rules, op), caller.kind === 'user' ? caller.user : null);
}

export function resolveRule(rule: Rule, user: UserRecord | null): Decision {
  if (rule === true) return ALLOW;
  if (rule === false || typeof rule !== 'object' || rule === null) return DENY;
  try {
    const filter = translate(rule, user);
    if (Object.keys(filter).length === 0) return ALLOW;
    if (filter === NEVER) return DENY;
    return { kind: 'filter', filter };
  } catch (e) {
    if (e instanceof NeedsUser) return DENY;
    throw e;
  }
}

function userView(user: UserRecord): Record<string, unknown> {
  const { id, email, role, full_name, ...rest } = user;
  return { id, email, role, full_name, data: rest };
}

function lookup(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

const TEMPLATE = /^\{\{\s*user\.([A-Za-z0-9_.]+)\s*\}\}$/;

function substitute(v: unknown, user: UserRecord | null): unknown {
  if (typeof v === 'string') {
    const m = TEMPLATE.exec(v);
    if (!m) return v;
    if (!user) throw new NeedsUser();
    const val = lookup(userView(user), m[1]!);
    if (val === undefined || val === null) throw new MissingValue();
    return val;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, user));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, user)]));
  }
  return v;
}

function translate(cond: Record<string, unknown>, user: UserRecord | null): Record<string, unknown> {
  const out: Record<string, unknown>[] = [];
  for (const [key, value] of Object.entries(cond)) {
    if (key === 'user_condition') {
      if (!user) throw new NeedsUser();
      try {
        const uc = substitute(value, user) as Record<string, unknown>;
        out.push(new Query(uc).test(userView(user)) ? ALWAYS : NEVER);
      } catch (e) {
        if (!(e instanceof MissingValue)) throw e;
        out.push(NEVER);
      }
    } else if (key === '$or' || key === '$and' || key === '$nor') {
      if (!Array.isArray(value)) throw new Error(`rls ${key} needs an array`);
      const subs = value.map((x) => translate(x as Record<string, unknown>, user));
      out.push(simplify(key, subs));
    } else {
      const field = key.startsWith('data.') ? key.slice(5) : key;
      try {
        out.push({ [field]: substitute(value, user) });
      } catch (e) {
        if (!(e instanceof MissingValue)) throw e;
        out.push(NEVER);
      }
    }
  }
  return simplify('$and', out);
}

/** Folds ALWAYS/NEVER so a rule like {$or:[{user_condition:admin}, {created_by_id:…}]} stays small. */
function simplify(op: '$and' | '$or' | '$nor', subs: Record<string, unknown>[]): Record<string, unknown> {
  const isAlways = (s: Record<string, unknown>) => s !== NEVER && Object.keys(s).length === 0;
  if (op === '$and') {
    if (subs.some((s) => s === NEVER)) return NEVER;
    const rest = subs.filter((s) => !isAlways(s));
    if (rest.length === 0) return ALWAYS;
    return rest.length === 1 ? rest[0]! : { $and: rest };
  }
  if (op === '$or') {
    if (subs.some(isAlways)) return ALWAYS;
    const rest = subs.filter((s) => s !== NEVER);
    if (rest.length === 0) return NEVER;
    return rest.length === 1 ? rest[0]! : { $or: rest };
  }
  // $nor
  if (subs.some(isAlways)) return NEVER;
  const rest = subs.filter((s) => s !== NEVER);
  return rest.length === 0 ? ALWAYS : { $nor: rest };
}

/** Field-level rule for one field and operation; write is shorthand for create+update. */
export function fieldDecision(rules: { create?: Rule; read?: Rule; update?: Rule; write?: Rule } | undefined, op: 'create' | 'read' | 'update', caller: Caller): Decision {
  if (!rules || caller.kind === 'service') return ALLOW;
  const rule = op === 'read' ? rules.read : (rules[op] ?? rules.write);
  if (rule === undefined) return ALLOW;
  return resolveRule(rule, actingUser(caller));
}
