/**
 * File storage for UploadFile / UploadPrivateFile: a local directory or any S3-compatible
 * bucket (AWS S3, Cloudflare R2, MinIO, Supabase Storage S3 endpoint).
 */
import { AwsClient } from 'aws4fetch';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface StoredFile {
  body: Uint8Array;
  contentType: string;
}

export interface FileStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,300}$/;
export function checkKey(key: string): string {
  if (!KEY.test(key) || key.includes('..') || key.includes('//')) throw new Error('Invalid file key');
  return key;
}

export class LocalFileStore implements FileStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private path(key: string) {
    const p = resolve(join(this.root, checkKey(key)));
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid file key');
    return p;
  }
  async put(key: string, body: Uint8Array, contentType: string) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
    await writeFile(`${p}.meta.json`, JSON.stringify({ contentType }));
  }
  async get(key: string) {
    try {
      const p = this.path(key);
      const body = await readFile(p);
      const meta = JSON.parse(await readFile(`${p}.meta.json`, 'utf8')) as { contentType: string };
      return { body: new Uint8Array(body), contentType: meta.contentType };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
}

export interface S3Settings {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com or https://s3.eu-central-1.amazonaws.com
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class S3FileStore implements FileStore {
  private readonly aws: AwsClient;
  private readonly s: S3Settings;
  constructor(s: S3Settings) {
    this.s = s;
    this.aws = new AwsClient({ accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey, region: s.region, service: 's3' });
  }
  private url(key: string) {
    const k = checkKey(key).split('/').map(encodeURIComponent).join('/');
    return `${this.s.endpoint.replace(/\/$/, '')}/${encodeURIComponent(this.s.bucket)}/${k}`;
  }
  async put(key: string, body: Uint8Array, contentType: string) {
    const r = await this.aws.fetch(this.url(key), { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Type': contentType } });
    if (!r.ok) throw new Error(`S3 upload failed: ${r.status}`);
  }
  async get(key: string) {
    const r = await this.aws.fetch(this.url(key), { method: 'GET' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`S3 read failed: ${r.status}`);
    return { body: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get('content-type') ?? 'application/octet-stream' };
  }
}
