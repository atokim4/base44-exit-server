import { serve, type ServerType } from '@hono/node-server';
import { createClient } from '@base44/sdk';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_ID, SERVICE_TOKEN, TEST_SCHEMAS } from './harness.ts';
import { startProcess } from './process.ts';

const status = async (p: Promise<unknown>) => p.then(() => 200, (e) => (e as { status?: number }).status);

let srv: Awaited<ReturnType<typeof startProcess>>;
let llm: ServerType;
let smtp: SMTPServer;
const llmCalls: Record<string, unknown>[] = [];
const mails: { to: string; raw: string }[] = [];
const client = (token?: string) => createClient({ serverUrl: srv.url, appId: APP_ID, token });
let user: { client: ReturnType<typeof client> };
let other: { client: ReturnType<typeof client> };

async function signUp(email: string) {
  const c = client();
  await c.auth.register({ email, password: 'correct horse battery' });
  await c.auth.loginViaEmailPassword(email, 'correct horse battery');
  return { client: c };
}

beforeAll(async () => {
  const fake = new Hono();
  fake.post('/v1/chat/completions', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    llmCalls.push(body);
    const content = body.response_format ? '```json\n{"sentiment":"positive","score":0.9}\n```' : 'Hello from the model';
    return c.json({ choices: [{ message: { role: 'assistant', content } }] });
  });
  llm = await new Promise((r) => {
    const x = serve({ fetch: fake.fetch, port: 0, hostname: '127.0.0.1' }, () => r(x));
  });
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    onData(stream, session, cb) {
      let raw = '';
      stream.on('data', (d) => (raw += d));
      stream.on('end', () => {
        mails.push({ to: session.envelope.rcptTo.map((r) => r.address).join(','), raw });
        cb();
      });
    },
  });
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
  const smtpPort = (smtp.server.address() as AddressInfo).port;
  const entitiesDir = mkdtempSync(join(tmpdir(), 'b44ent-'));
  for (const sc of TEST_SCHEMAS) writeFileSync(join(entitiesDir, `${sc.name}.jsonc`), `// test schema\n${JSON.stringify(sc, null, 2)}`);
  srv = await startProcess({
    APP_ID,
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
    SERVICE_TOKEN,
    ENTITIES_DIR: entitiesDir,
    LLM_BASE_URL: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`,
    LLM_MODEL: 'test-model',
    SMTP_URL: `smtp://127.0.0.1:${smtpPort}`,
    SMTP_FROM: 'Shop <no-reply@shop.example>',
    FILES_DIR: mkdtempSync(join(tmpdir(), 'b44files-')),
    FUNCTIONS_DIR: join(import.meta.dirname, 'fixtures/functions'),
    RATE_LIMIT_PER_MINUTE: '5',
    FN_TEST_VAR: 'from-env',
  });
  user = await signUp('maker@example.com');
  other = await signUp('other@example.com');
});
afterAll(async () => {
  await srv?.stop();
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => smtp.close(() => r()));
});

describe('Core.UploadFile / private files', () => {
  it('uploads through the SDK and serves the public URL with safe headers', async () => {
    const file = new File(['hello world'], 'note.txt', { type: 'text/plain' });
    const { file_url } = await user.client.integrations.Core.UploadFile({ file });
    expect(file_url).toMatch(new RegExp(`^${srv.url}/files/public/`));
    const r = await fetch(file_url);
    expect(await r.text()).toBe('hello world');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });
  it('html uploads are served as attachments in a sandbox, never inline', async () => {
    const file = new File(['<script>alert(1)</script>'], 'x.html', { type: 'text/html' });
    const { file_url } = await user.client.integrations.Core.UploadFile({ file });
    const r = await fetch(file_url);
    expect(r.headers.get('content-disposition')).toBe('attachment');
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
  });
  it('private files need a signed URL from their owner', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'scan.pdf', { type: 'application/pdf' });
    const { file_uri } = await user.client.integrations.Core.UploadPrivateFile({ file });
    expect((await fetch(`${srv.url}/files/${file_uri}`)).status).toBe(403);
    expect(await status(other.client.integrations.Core.CreateFileSignedUrl({ file_uri }))).toBe(403);
    const { signed_url } = await user.client.integrations.Core.CreateFileSignedUrl({ file_uri, expires_in: 60 });
    const r = await fetch(signed_url);
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect((await fetch(signed_url.replace(/sig=.{4}/, 'sig=AAAA'))).status).toBe(403);
  });
  it('anonymous uploads are refused by default', async () => {
    expect(await status(client().integrations.Core.UploadFile({ file: new File(['x'], 'x.txt') }))).toBe(401);
  });
});

describe('Core.InvokeLLM via an OpenAI-compatible endpoint', () => {
  it('returns a string for plain prompts', async () => {
    expect(await user.client.integrations.Core.InvokeLLM({ prompt: 'Say hi' })).toBe('Hello from the model');
    expect(llmCalls.at(-1)).toMatchObject({ model: 'test-model', messages: [{ role: 'user', content: 'Say hi' }] });
  });
  it('returns a parsed object for response_json_schema', async () => {
    const schema = { type: 'object', properties: { sentiment: { type: 'string' }, score: { type: 'number' } } };
    const out = await user.client.integrations.Core.InvokeLLM({ prompt: 'Rate: great!', response_json_schema: schema });
    expect(out).toEqual({ sentiment: 'positive', score: 0.9 });
    expect(llmCalls.at(-1)!.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'response', schema, strict: false } });
  });
  it('rate-limits per user', async () => {
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await status(other.client.integrations.Core.InvokeLLM({ prompt: 'x' })));
    expect(results.filter((x) => x === 429).length).toBeGreaterThan(0);
  });
});

describe('Core.SendEmail', () => {
  it('sends to app users and refuses arbitrary recipients (no spam relay)', async () => {
    const r = await user.client.integrations.Core.SendEmail({ to: 'other@example.com', subject: 'Hi', body: '<b>Hello</b>', from_name: 'Shop' });
    expect(r.success).toBe(true);
    const m = mails.at(-1)!;
    expect(m.to).toBe('other@example.com');
    expect(m.raw).toContain('Subject: Hi');
    expect(m.raw).toContain('<b>Hello</b>');
    expect(m.raw).toMatch(/From: Shop <no-reply@shop\.example>/);
    expect(await status(user.client.integrations.Core.SendEmail({ to: 'stranger@example.org', subject: 'x', body: 'y' }))).toBe(403);
  });
  it('unknown Core endpoints are 501', async () => {
    expect(await status((user.client.integrations.Core as any).SomethingElse({ a: 1 }))).toBe(501);
  });
});

describe('functions.invoke runs an exported Deno-style function unmodified', () => {
  it('loads Deno.serve handlers and reports Deno-only imports', () => {
    expect(srv.log()).toContain('1 functions');
    expect(srv.log()).toContain('function broken not loaded');
    expect(srv.log()).toContain('Deno-only import');
  });
  it('the function sees the caller via auth.me() and can use asServiceRole', async () => {
    await other.client.entities.Task.create({ title: 'someone else task' });
    const res = await user.client.functions.invoke('whoami', { msg: 'hi' });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ email: 'maker@example.com', total: 1, env: 'from-env' });
    const note = await user.client.entities.Post.get(res.data.note_id);
    expect(note.body).toBe('from maker@example.com: hi');
  });
  it('an error thrown inside the function (auth.me() for an anonymous caller) becomes a 500', async () => {
    expect(await status(client().functions.invoke('whoami', { msg: 'x' }))).toBe(500);
  });
  it('missing and broken functions give clear errors', async () => {
    expect(await status(user.client.functions.invoke('nope', {}))).toBe(404);
    expect(await status(user.client.functions.invoke('broken', {}))).toBe(404);
  });
});
