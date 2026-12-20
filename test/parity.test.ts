/**
 * Parity: the UNMODIFIED official @base44/sdk drives every supported surface against this
 * server, and every response is validated against JSON Schema generated from the SDK's own
 * .d.ts (resources/sdk-schemas.json, additionalProperties: false). The SDK itself accepts any
 * shape, so this is the check that a typed app would actually get what its types promise.
 * PARITY_OUT=path writes the per-surface table as JSON.
 */
import { Ajv, type ValidateFunction } from 'ajv';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeSchema } from '../src/entities/schema.ts';
import { startServer } from './harness.ts';

const root = join(import.meta.dirname, '..');
const bundle = JSON.parse(readFileSync(join(root, 'resources/sdk-schemas.json'), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addSchema({ $id: 'sdk', definitions: bundle.definitions });
const validators = new Map<string, ValidateFunction>();
function check(type: string, value: unknown) {
  const v = validators.get(type) ?? ajv.getSchema(`sdk#/definitions/${type}`);
  if (!v) throw new Error(`no schema for ${type}`);
  validators.set(type, v);
  const ok = v(value);
  return { ok: !!ok, errors: ok ? [] : (v.errors ?? []).map((e) => `${e.instancePath} ${e.message}`) };
}

type Row = { surface: string; sdkCall: string; type: string; result: 'parity' | 'schema-mismatch' | 'error' | 'unsupported'; detail?: string };
const rows: Row[] = [];
let s: Awaited<ReturnType<typeof startServer>>;
let a: Awaited<ReturnType<typeof s.user>>;

async function probe(surface: string, sdkCall: string, type: string, fn: () => Promise<unknown>) {
  try {
    const value = await fn();
    const r = check(type, value);
    rows.push({ surface, sdkCall, type, result: r.ok ? 'parity' : 'schema-mismatch', detail: r.errors.slice(0, 3).join('; ') || undefined });
    return value;
  } catch (e) {
    rows.push({ surface, sdkCall, type, result: 'error', detail: String((e as Error).message) });
    return undefined;
  }
}

beforeAll(async () => {
  process.env.PARITY = '1';
  s = await startServer();
  s.schemas.set(
    'Probe',
    normalizeSchema(
      {
        name: 'Probe',
        properties: { title: { type: 'string' }, status: { type: 'string' }, priority: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } } },
        required: ['title'],
        rls: { create: { created_by_id: '{{user.id}}' }, read: { created_by_id: '{{user.id}}' }, update: { created_by_id: '{{user.id}}' }, delete: { created_by_id: '{{user.id}}' } },
      },
      'Probe',
    ),
  );
  a = await s.user('parity@example.com');
});
afterAll(async () => {
  if (process.env.PARITY_OUT) {
    writeFileSync(process.env.PARITY_OUT, JSON.stringify({ sdkVersion: bundle.sdkVersion, generated: 'test/parity.test.ts', rows }, null, 1) + '\n');
  }
  await s.close();
});

describe('parity with the official SDK types', () => {
  it('ServerEntityFields copy matches the installed SDK .d.ts', () => {
    const dts = readFileSync(join(root, 'node_modules/@base44/sdk/dist/modules/entities.types.d.ts'), 'utf8');
    const body = (txt: string) => /interface ServerEntityFields \{([\s\S]*?)\n\}/.exec(txt)![1]!.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
    const copy = readFileSync(join(root, 'scripts/sdk-types.ts'), 'utf8');
    expect(body(copy)).toBe(body(dts));
  });

  it('every supported surface returns what the SDK types promise', async () => {
    const P = a.client.entities.Probe;
    const c = a.client;
    const created = (await probe('entities.create', 'entities.X.create(data)', 'ProbeRecord', () => P.create({ title: 'one', priority: 1, tags: ['x'] }))) as { id: string };
    await probe('entities.bulkCreate', 'entities.X.bulkCreate([…])', 'ProbeArray', () => P.bulkCreate([{ title: 'two', priority: 2 }, { title: 'three', priority: 3, status: 'open' }]));
    await probe('entities.get', 'entities.X.get(id)', 'ProbeRecord', () => P.get(created.id));
    await probe('entities.list', "entities.X.list('-created_date', 10)", 'ProbeArray', () => P.list('-created_date', 10));
    await probe('entities.filter', "entities.X.filter({priority: {$gte: 2}}, 'priority')", 'ProbeArray', () => P.filter({ priority: { $gte: 2 } }, 'priority'));
    const page = (await probe('entities.cursorPage', 'entities.X.list({limit: 2, sort})', 'ProbePage', () => P.list({ limit: 2, sort: 'priority' }))) as { next_cursor: string };
    await probe('entities.cursorPage (next)', 'entities.X.list({cursor})', 'ProbePage', () => P.list({ cursor: page.next_cursor, limit: 2, sort: 'priority' }));
    await probe('entities.distinct', "entities.X.filter({}, {distinct: 'status'})", 'ProbeDistinctPage', () => P.filter({}, { distinct: 'status' }));
    await probe('entities.update', 'entities.X.update(id, data)', 'ProbeRecord', () => P.update(created.id, { status: 'done' }));
    await probe('entities.bulkUpdate', 'entities.X.bulkUpdate([{id,…}])', 'ProbeArray', () => P.bulkUpdate([{ id: created.id, priority: 9 }]));
    await probe('entities.updateMany', 'entities.X.updateMany(q, {$inc})', 'SdkUpdateMany', () => P.updateMany({ priority: { $lt: 5 } }, { $inc: { priority: 10 } }));
    await probe('entities.upsert', "entities.X.upsert([…], {key: 'title'})", 'ProbeUpsert', () => P.upsert([{ title: 'two', status: 'merged' }, { title: 'four' }], { key: 'title' }));
    await probe('entities.aggregate', "entities.X.aggregate({groupBy: 'status', sum: 'priority'})", 'SdkAggregate', () => P.aggregate({ groupBy: 'status', sum: 'priority' }));
    // count() unwraps { count } itself, so the check is on the number it returns
    const n = await P.count({}).catch((e: Error) => e);
    rows.push({ surface: 'entities.count', sdkCall: 'entities.X.count(q)', type: 'number', result: typeof n === 'number' && n >= 3 ? 'parity' : 'error', detail: typeof n === 'number' ? undefined : String(n) });
    await probe('entities.importEntities', 'entities.X.importEntities(file)', 'ProbeImport', () => P.importEntities(new File(['title,priority\nfrom csv,4\n'], 'p.csv', { type: 'text/csv' })));
    await probe('entities.delete', 'entities.X.delete(id)', 'SdkDelete', () => P.delete(created.id));
    await probe('entities.deleteMany', 'entities.X.deleteMany(q)', 'SdkDeleteMany', () => P.deleteMany({ title: 'four' }));

    await probe('auth.me', 'auth.me()', 'SdkUser', () => c.auth.me());
    await probe('auth.updateMe', 'auth.updateMe(data)', 'SdkUser', () => c.auth.updateMe({ full_name: 'Parity Probe', plan: 'pro' }));
    await probe('auth.loginViaEmailPassword', 'auth.loginViaEmailPassword(email, pw)', 'SdkLogin', () => s.client().auth.loginViaEmailPassword('parity@example.com', 'correct horse battery'));
    await probe('app.getPublicSettings', 'GET public-settings/by-id (AuthContext)', 'SdkPublicSettings', () =>
      fetch(`${s.url}/api/apps/public/prod/public-settings/by-id/${'6650f0c0ffee000000000001'}`).then((r) => r.json()),
    );
    await probe('integrations.Core.UploadFile', 'integrations.Core.UploadFile({file})', 'SdkUploadFile', () => c.integrations.Core.UploadFile({ file: new File(['x'], 'x.txt') }));
    const priv = (await probe('integrations.Core.UploadPrivateFile', 'integrations.Core.UploadPrivateFile({file})', 'SdkUploadPrivateFile', () =>
      c.integrations.Core.UploadPrivateFile({ file: new File(['y'], 'y.txt') }),
    )) as { file_uri: string };
    await probe('integrations.Core.CreateFileSignedUrl', 'integrations.Core.CreateFileSignedUrl({file_uri})', 'SdkSignedUrl', () => c.integrations.Core.CreateFileSignedUrl({ file_uri: priv.file_uri }));

    const bad = rows.filter((r) => r.result !== 'parity');
    expect(bad).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(24);
  });

  it('unsupported surfaces fail loudly (501/404), never with a fake success', async () => {
    const h = { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' };
    const app = `${s.url}/api/apps/6650f0c0ffee000000000001`;
    const cases: [string, string, string, RequestInit][] = [
      ['payments', 'payments.listPurchases()', `${app}/payments/purchases`, { headers: h }],
      ['agents', 'agents.listConversations()', `${app}/agents/conversations`, { headers: h }],
      ['integrations.Core.ExtractDataFromUploadedFile', 'integrations.Core.ExtractDataFromUploadedFile()', `${app}/integration-endpoints/Core/ExtractDataFromUploadedFile`, { method: 'POST', headers: h, body: '{}' }],
      ['integrations.installable', 'integrations.Slack.x()', `${app}/integration-endpoints/installable/Slack/integration-endpoints/x`, { method: 'POST', headers: h, body: '{}' }],
      ['connectors', 'connectors.getAccessToken()', `${app}/external-auth/tokens/googlecalendar`, { headers: h }],
      ['entities.subscribe', 'entities.X.subscribe() (socket.io)', `${s.url}/ws-user-apps/socket.io/?EIO=4&transport=polling`, {}],
    ];
    for (const [surface, sdkCall, url, init] of cases) {
      const r = await fetch(url, init);
      expect([404, 501], surface).toContain(r.status);
      rows.push({ surface, sdkCall, type: '-', result: 'unsupported' as Row['result'], detail: `HTTP ${r.status}` });
    }
  });
});
