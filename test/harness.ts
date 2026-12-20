import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createClient } from '@base44/sdk';
import { configFromEnv, type Config } from '../src/config.ts';
import { normalizeSchema, type EntitySchema } from '../src/entities/schema.ts';
import { MemoryMailer } from '../src/integrations/mailer.ts';
import { buildServer } from '../src/server.ts';
import { freshDb } from './db.ts';

export const APP_ID = '6650f0c0ffee000000000001';
export const SERVICE_TOKEN = 'svc_test_token_only_for_tests_0123456789';

export const TEST_SCHEMAS: EntitySchema[] = [
  normalizeSchema(
    {
      name: 'Task',
      type: 'object',
      properties: {
        title: { type: 'string' },
        status: { type: 'string', enum: ['open', 'done'], default: 'open' },
        priority: { type: 'number' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['title'],
      rls: {
        create: { created_by_id: '{{user.id}}' },
        read: { $or: [{ created_by_id: '{{user.id}}' }, { user_condition: { role: 'admin' } }] },
        update: { created_by_id: '{{user.id}}' },
        delete: { $or: [{ created_by_id: '{{user.id}}' }, { user_condition: { role: 'admin' } }] },
      },
    },
    'Task',
  ),
  normalizeSchema(
    {
      name: 'Post',
      properties: { body: { type: 'string' }, score: { type: 'number' }, category: { type: 'string' } },
      rls: { create: { created_by_id: '{{user.id}}' }, read: true, update: { created_by_id: '{{user.id}}' }, delete: { created_by_id: '{{user.id}}' } },
    },
    'Post',
  ),
  normalizeSchema(
    {
      name: 'Employee',
      properties: {
        name: { type: 'string' },
        salary: { type: 'number', rls: { read: { user_condition: { role: 'admin' } }, write: { user_condition: { role: 'admin' } } } },
        status: { type: 'string', rls: { create: true, update: { user_condition: { role: 'admin' } } } },
      },
      rls: { create: true, read: true, update: true, delete: { user_condition: { role: 'admin' } } },
    },
    'Employee',
  ),
];

export async function startServer(over: Record<string, string> = {}) {
  const db = await freshDb();
  const config: Config = configFromEnv({
    APP_ID,
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
    DATABASE_URL: 'unused',
    SERVICE_TOKEN,
    ...over,
  });
  const mailer = new MemoryMailer();
  const schemas = new Map(TEST_SCHEMAS.map((s) => [s.name, s]));
  const built = await buildServer({ config, db, mailer, schemas });
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: built.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** The official, unmodified SDK pointed at our server: the one-line change an exported app makes. */
  const client = (token?: string) => createClient({ serverUrl: url, appId: APP_ID, token });
  const service = (token?: string) => createClient({ serverUrl: url, appId: APP_ID, token: SERVICE_TOKEN, serviceToken: SERVICE_TOKEN });
  async function user(email: string, password = 'correct horse battery') {
    const c = client();
    await c.auth.register({ email, password });
    const { access_token } = await c.auth.loginViaEmailPassword(email, password);
    return { client: c, token: access_token };
  }
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.close();
  };
  return { ...built, url, db, mailer, client, service, user, close };
}
