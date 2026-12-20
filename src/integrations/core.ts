/**
 * integrations.Core.* (POST /api/apps/{appId}/integration-endpoints/Core/{name}, R2):
 *  UploadFile -> { file_url }, UploadPrivateFile -> { file_uri }, CreateFileSignedUrl -> { signed_url },
 *  InvokeLLM -> string, or an object when response_json_schema is given,
 *  SendEmail -> { success, message_id }, GenerateImage -> { url } (when an image endpoint is set).
 * Everything else under Core answers 501 with its name.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { Env } from '../app.ts';
import type { Caller } from '../context.ts';
import { actingUser } from '../context.ts';
import type { Db } from '../db/db.ts';
import { objectBody } from '../http/body.ts';
import { badRequest, forbidden, HttpError, notFound, notImplemented, unauthorized } from '../http/errors.ts';
import type { Mailer } from './mailer.ts';
import { checkKey, type FileStore } from './storage.ts';
import { invokeLLM, type LlmSettings } from './llm.ts';

export interface CoreSettings {
  appId: string;
  serverUrl: string;
  secret: string;
  db: Db;
  files: FileStore;
  mailer: Mailer;
  llm: LlmSettings | null;
  maxUploadBytes: number;
  /** Who may call LLM / email / upload: "user" (default) or "anyone". */
  integrationAccess: 'user' | 'anyone';
  /** SendEmail only to registered users of the app unless this is true (stops the server being a spam relay). */
  emailAnyRecipient: boolean;
  /** Per-caller calls per minute for InvokeLLM, GenerateImage and SendEmail. */
  rateLimitPerMinute: number;
}

const MIME_OK = /^[\w.+-]+\/[\w.+-]+$/;
const EXT = /\.([A-Za-z0-9]{1,8})$/;

function sign(secret: string, key: string, exp: number): string {
  return createHmac('sha256', secret).update(`file:${key}:${exp}`).digest('base64url');
}

export function mountCore(api: Hono<Env>, s: CoreSettings): void {
  const base = s.serverUrl.replace(/\/$/, '');
  const hits = new Map<string, number[]>();

  function allow(c: Context<Env>): Caller {
    const who = c.get('caller');
    if (who.kind === 'anon' && s.integrationAccess === 'user') throw unauthorized('Sign in to use this integration');
    return who;
  }

  function limit(who: Caller, c: Context<Env>, name: string) {
    if (who.kind === 'service') return;
    const id = `${name}:${who.kind === 'user' ? who.user.id : (c.req.header('x-base44-anonymous-id') ?? c.req.header('x-forwarded-for') ?? 'anon')}`;
    const now = Date.now();
    const recent = (hits.get(id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= s.rateLimitPerMinute) throw new HttpError(429, 'Too many requests, slow down', 'rate_limited');
    recent.push(now);
    hits.set(id, recent);
  }

  async function readUpload(c: Context<Env>): Promise<{ bytes: Uint8Array; type: string; name: string }> {
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > s.maxUploadBytes + 64 * 1024) throw new HttpError(413, 'File too large', 'too_large');
    const form = await c.req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') throw badRequest('Send the file as multipart field "file"');
    if (file.size > s.maxUploadBytes) throw new HttpError(413, 'File too large', 'too_large');
    const type = MIME_OK.test(file.type) ? file.type : 'application/octet-stream';
    return { bytes: new Uint8Array(await file.arrayBuffer()), type, name: file.name || 'file' };
  }

  async function store(c: Context<Env>, isPrivate: boolean): Promise<string> {
    const who = allow(c);
    const { bytes, type, name } = await readUpload(c);
    const ext = EXT.exec(name)?.[1]?.toLowerCase();
    const key = checkKey(`${isPrivate ? 'private' : 'public'}/${s.appId}/${randomBytes(12).toString('hex')}${ext ? `.${ext}` : ''}`);
    await s.files.put(key, bytes, type);
    await s.db.query(`INSERT INTO b44_files (app_id, key, private, content_type, size, owner_id) VALUES ($1, $2, $3, $4, $5, $6)`, [
      s.appId,
      key,
      isPrivate,
      type,
      bytes.byteLength,
      actingUser(who)?.id ?? null,
    ]);
    return key;
  }

  api.post('/integration-endpoints/Core/UploadFile', async (c) => {
    const key = await store(c, false);
    return c.json({ file_url: `${base}/files/${key}` });
  });

  api.post('/integration-endpoints/Core/UploadPrivateFile', async (c) => {
    const key = await store(c, true);
    return c.json({ file_uri: key });
  });

  api.post('/integration-endpoints/Core/CreateFileSignedUrl', async (c) => {
    const who = allow(c);
    const b = await objectBody(c);
    const key = typeof b.file_uri === 'string' ? b.file_uri : '';
    const meta = await s.db.query<{ owner_id: string | null }>(`SELECT owner_id FROM b44_files WHERE app_id = $1 AND key = $2 AND private`, [s.appId, key]);
    const row = meta.rows[0];
    if (!row) throw notFound('File not found');
    const me = actingUser(who);
    const admin = who.kind === 'service' || me?.role === 'admin';
    if (!admin && row.owner_id !== (me?.id ?? null)) throw forbidden('Not your file');
    const ttl = Math.min(Math.max(Number(b.expires_in ?? 300) || 300, 1), 7 * 24 * 3600);
    const exp = Math.floor(Date.now() / 1000) + ttl;
    return c.json({ signed_url: `${base}/files/${key}?exp=${exp}&sig=${sign(s.secret, key, exp)}` });
  });

  api.post('/integration-endpoints/Core/InvokeLLM', async (c) => {
    const who = allow(c);
    if (!s.llm) throw notImplemented('InvokeLLM needs LLM_BASE_URL and LLM_MODEL on the server');
    limit(who, c, 'llm');
    const b = await objectBody(c);
    const out = await invokeLLM(s.llm, b);
    return c.json(out as object);
  });

  api.post('/integration-endpoints/Core/GenerateImage', async (c) => {
    const who = allow(c);
    if (!s.llm?.imageModel) throw notImplemented('GenerateImage needs LLM_IMAGE_MODEL on the server');
    limit(who, c, 'image');
    const b = await objectBody(c);
    if (typeof b.prompt !== 'string' || !b.prompt.trim()) throw badRequest('prompt is required');
    const r = await fetch(`${s.llm.baseUrl.replace(/\/$/, '')}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(s.llm.apiKey ? { Authorization: `Bearer ${s.llm.apiKey}` } : {}) },
      body: JSON.stringify({ model: s.llm.imageModel, prompt: b.prompt, n: 1 }),
    });
    if (!r.ok) throw new HttpError(502, `Image provider error ${r.status}`, 'upstream');
    const j = (await r.json()) as { data?: { url?: string; b64_json?: string }[] };
    const img = j.data?.[0];
    if (img?.url) return c.json({ url: img.url });
    if (!img?.b64_json) throw new HttpError(502, 'Image provider returned no image', 'upstream');
    const key = checkKey(`public/${s.appId}/${randomBytes(12).toString('hex')}.png`);
    const bytes = new Uint8Array(Buffer.from(img.b64_json, 'base64'));
    await s.files.put(key, bytes, 'image/png');
    await s.db.query(`INSERT INTO b44_files (app_id, key, private, content_type, size, owner_id) VALUES ($1, $2, false, 'image/png', $3, $4)`, [
      s.appId,
      key,
      bytes.byteLength,
      actingUser(who)?.id ?? null,
    ]);
    return c.json({ url: `${base}/files/${key}` });
  });

  api.post('/integration-endpoints/Core/SendEmail', async (c) => {
    const who = allow(c);
    limit(who, c, 'email');
    const b = await objectBody(c);
    const to = typeof b.to === 'string' ? b.to.trim().toLowerCase() : '';
    if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) throw badRequest('to must be one email address');
    if (typeof b.subject !== 'string' || !b.subject.trim()) throw badRequest('subject is required');
    if (!s.emailAnyRecipient && who.kind !== 'service') {
      const known = await s.db.query(`SELECT 1 FROM b44_records WHERE app_id = $1 AND entity = 'User' AND lower(data->>'email') = $2`, [s.appId, to]);
      if (!known.rowCount) throw forbidden('SendEmail can only reach users of this app (set EMAIL_ANY_RECIPIENT=true to allow any address)');
    }
    const html = typeof b.html === 'string' ? b.html : typeof b.body === 'string' ? b.body : undefined;
    const text = typeof b.text === 'string' ? b.text : undefined;
    const attachments = Array.isArray(b.attachments)
      ? (b.attachments as Record<string, unknown>[]).slice(0, 10).map((a) => {
          if (typeof a.filename !== 'string') throw badRequest('Each attachment needs a filename');
          if (typeof a.content === 'string') return { filename: a.filename, content: a.content };
          throw badRequest('Attachments by file_url are not supported yet; send content');
        })
      : undefined;
    const sent = await s.mailer.send({
      to,
      subject: b.subject.slice(0, 300),
      html,
      text: text ?? (html ? undefined : ''),
      fromName: typeof b.from_name === 'string' ? b.from_name.slice(0, 100) : undefined,
      attachments,
    });
    return c.json({ success: true, message_id: sent.messageId });
  });

  api.post('/integration-endpoints/Core/:name', (c) => {
    throw notImplemented(`integrations.Core.${c.req.param('name')} is not supported by base44-exit-server`);
  });
}

/** GET /files/<key>: public files directly, private files with a valid signature. */
export function mountFiles(app: Hono<Env>, s: Pick<CoreSettings, 'files' | 'secret'>): void {
  app.get('/files/*', async (c) => {
    const key = c.req.path.slice('/files/'.length);
    try {
      checkKey(key);
    } catch {
      throw notFound('File not found');
    }
    if (key.startsWith('private/')) {
      const exp = Number(c.req.query('exp'));
      const sig = Buffer.from(c.req.query('sig') ?? '', 'base64url');
      const want = Buffer.from(sign(s.secret, key, exp), 'base64url');
      if (!Number.isFinite(exp) || exp * 1000 < Date.now() || sig.length !== want.length || !timingSafeEqual(sig, want)) {
        throw forbidden('Link expired or invalid');
      }
    } else if (!key.startsWith('public/')) {
      throw notFound('File not found');
    }
    const f = await s.files.get(key);
    if (!f) throw notFound('File not found');
    const inline = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|video\/mp4|audio\/mpeg)$/.test(f.contentType);
    return c.body(f.body as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': f.contentType,
      'Content-Disposition': inline ? 'inline' : 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': key.startsWith('private/') ? 'private, no-store' : 'public, max-age=31536000, immutable',
    });
  });
}
