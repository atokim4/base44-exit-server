/**
 * Real-app proof: the exported Base44 app Martin-Christian/typenquiz (MIT), built without source edits,
 * BEFORE = its build with no Base44 backend behind it, AFTER = the same build served by base44-exit-server.
 * Drives Chrome with playwright-core; writes e2e/results/typenquiz.json and screenshots.
 *   bash e2e/prepare-typenquiz.sh && node e2e/typenquiz.ts
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { chromium, type Page } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const APP = resolve(process.env.APP_DIR ?? join(import.meta.dirname, '.apps/typenquiz'));
const DIST = join(APP, 'dist');
const OUT = join(import.meta.dirname, 'results');
const APP_ID = 'typenquiz-local';
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const port = () =>
  new Promise<number>((r) => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
/** BEFORE: the exported build served as plain static files, nothing behind /api (Base44 removed). */
function staticOnly(p: number): Promise<Server> {
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"message":"no backend"}');
      return;
    }
    let f = join(DIST, decodeURIComponent(url.pathname));
    if (!f.startsWith(DIST) || !existsSync(f) || statSync(f).isDirectory()) f = join(DIST, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[extname(f)] ?? 'application/octet-stream' });
    createReadStream(f).pipe(res);
  });
  return new Promise((r) => srv.listen(p, '127.0.0.1', () => r(srv)));
}

type Step = { step: string; ok: boolean; detail?: string; screenshot?: string };
const steps: Step[] = [];
async function step(name: string, fn: () => Promise<string | void>, page?: Page, shot?: string) {
  try {
    const detail = (await fn()) ?? undefined;
    if (page && shot) await page.screenshot({ path: join(OUT, shot), fullPage: false });
    steps.push({ step: name, ok: true, detail, screenshot: shot });
    console.log(`ok   ${name}${detail ? ` (${detail})` : ''}`);
  } catch (e) {
    if (page && shot) await page.screenshot({ path: join(OUT, `FAILED-${shot}`) }).catch(() => {});
    steps.push({ step: name, ok: false, detail: String((e as Error).message).split('\n')[0] });
    console.log(`FAIL ${name}: ${(e as Error).message.split('\n')[0]}`);
  }
}

if (!existsSync(join(DIST, 'index.html'))) throw new Error(`No build at ${DIST}; run e2e/prepare-typenquiz.sh first`);

const pgDir = mkdtempSync(join(tmpdir(), 'b44e2e-pg-'));
const pgPort = await port();
const pg = new EmbeddedPostgres({ databaseDir: pgDir, user: 'postgres', password: 'postgres', port: pgPort, persistent: false, onLog: () => {} });
await pg.initialise();
await pg.start();
await pg.createDatabase('typenquiz');

const apiPort = await port();
const SERVER = `http://127.0.0.1:${apiPort}`;
const server = spawn(process.execPath, ['src/main.ts'], {
  cwd: ROOT,
  env: {
    PATH: process.env.PATH,
    APP_ID,
    APP_NAME: 'typenquiz',
    DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${pgPort}/typenquiz`,
    JWT_SECRET: 'e2e-only-secret-e2e-only-secret-e2e-only',
    PORT: String(apiPort),
    SERVER_URL: SERVER,
    APP_URL: SERVER,
    STATIC_DIR: DIST,
    ENTITIES_DIR: join(APP, 'base44/entities'),
    FUNCTIONS_DIR: join(APP, 'base44/functions'),
    FILES_DIR: mkdtempSync(join(tmpdir(), 'b44e2e-files-')),
    PUBLIC_SETTINGS: 'private_with_login',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout!.on('data', (d) => (serverLog += d));
server.stderr!.on('data', (d) => (serverLog += d));
for (let i = 0; i < 100 && !(await fetch(`${SERVER}/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));

const beforePort = await port();
const before = await staticOnly(beforePort);
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
const apiFailures: string[] = [];
const expectedAuthRequired: string[] = [];
const beforeApiFailures: string[] = [];
const consoleErrors: string[] = [];
page.on('response', (r) => {
  if (!r.url().includes('/api/') || r.status() < 400) return;
  const line = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
  if (!r.url().startsWith(SERVER)) beforeApiFailures.push(line);
  // a private app answers 403 auth_required here before sign-in; AuthContext then calls redirectToLogin()
  else if (r.status() === 403 && r.url().includes('/public-settings/by-id/')) expectedAuthRequired.push(line);
  else apiFailures.push(line);
});
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200));
});

const EMAIL = 'owner@example.com';
const PASSWORD = 'typenquiz e2e password';
const TITLE = 'Welcher Kaffee passt zu dir?';

try {
  await step(
    'BEFORE: exported build with no Base44 backend is an empty shell (no sign-in, no data, no admin tools)',
    async () => {
      await page.goto(`http://127.0.0.1:${beforePort}/`);
      await page.waitForTimeout(4000);
      if (await page.getByText('Neues Quiz').count()) throw new Error('admin tools visible without a backend');
      if (!beforeApiFailures.length) throw new Error('expected failing /api calls');
      return `${beforeApiFailures.length} /api calls failed: ${[...new Set(beforeApiFailures.map((l) => l.split(' ').slice(1).join(' ')))].join(', ')}`;
    },
    page,
    'before.png',
  );

  await step(
    'AFTER: same build on base44-exit-server redirects to the hosted /login',
    async () => {
      await page.goto(`${SERVER}/`);
      await page.waitForURL(/\/login\?from_url=/, { timeout: 15000 });
      return new URL(page.url()).pathname;
    },
    page,
    'after-1-login.png',
  );

  await step(
    'register on the hosted page; first user becomes admin; back in the app with a token',
    async () => {
      await page.click('#sw');
      await page.fill('#email', EMAIL);
      await page.fill('#password', PASSWORD);
      await page.click('#submit');
      await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
      await page.getByText('Neues Quiz').first().waitFor({ timeout: 15000 });
      const stored = await page.evaluate(() => localStorage.getItem('base44_access_token'));
      if (!stored) throw new Error('token was not stored by the app');
      if (page.url().includes('access_token=')) throw new Error('token left in the URL');
      return 'admin dashboard visible, token in localStorage, URL clean';
    },
    page,
    'after-2-dashboard-empty.png',
  );

  await step(
    'create a quiz in the builder (entities.Quiz.create) and see it on the dashboard (list)',
    async () => {
      await page.getByText('Neues Quiz').first().click();
      await page.waitForURL(/\/builder/);
      await page.getByPlaceholder('Welches Hogwarts-Haus passt zu dir?').fill(TITLE);
      await page.getByRole('button', { name: 'Speichern' }).click();
      await page.waitForURL(/\/builder\?id=/, { timeout: 15000 });
      await page.goto(`${SERVER}/`);
      await page.getByText(TITLE).first().waitFor({ timeout: 15000 });
      await page.waitForTimeout(1200); // let the card's fade-in finish before the screenshot
      return 'quiz listed after reload';
    },
    page,
    'after-3-dashboard-quiz.png',
  );

  await step('the record is in Postgres with Base44 server fields and the creator', async () => {
    const token = await page.evaluate(() => localStorage.getItem('base44_access_token'));
    const r = await fetch(`${SERVER}/api/apps/${APP_ID}/entities/Quiz?q=${encodeURIComponent(JSON.stringify({ title: TITLE }))}`, { headers: { Authorization: `Bearer ${token}` } });
    const rows = (await r.json()) as Record<string, unknown>[];
    const q = rows[0];
    if (!q || q.created_by !== EMAIL || typeof q.id !== 'string' || typeof q.created_date !== 'string') throw new Error(JSON.stringify(rows).slice(0, 200));
    return `id ${q.id}, created_by ${q.created_by}`;
  });

  await step('logout goes through the server and returns to the login page', async () => {
    await page.evaluate(() => {
      localStorage.removeItem('base44_access_token');
      localStorage.removeItem('token');
    });
    await page.goto(`${SERVER}/api/apps/auth/logout?from_url=${encodeURIComponent(`${SERVER}/`)}`);
    await page.waitForURL(/\/login\?from_url=/, { timeout: 15000 });
    return 'signed out';
  });

  await step('the backend function loaded unmodified (Deno.serve on Node)', async () => {
    if (!/1 functions/.test(serverLog)) throw new Error(serverLog.slice(0, 300));
    return serverLog.match(/app [^\n]+/)?.[0];
  });
} finally {
  await browser.close();
  before.close();
  server.kill('SIGTERM');
  await new Promise((r) => server.once('exit', r));
  await pg.stop();
  rmSync(pgDir, { recursive: true, force: true });
}

const result = {
  app: 'Martin-Christian/typenquiz',
  license: 'MIT',
  commit: 'd0f0ffe0e47ccbf82691cc2cd1d13742bfab1993',
  sourceEdits: 0,
  env: { VITE_BASE44_APP_ID: APP_ID },
  steps,
  apiFailures,
  expectedAuthRequired: expectedAuthRequired.length,
  beforeApiFailures,
  consoleErrors: consoleErrors.filter((e) => !e.includes('media.base44.com')),
  passed: steps.every((s) => s.ok) && apiFailures.length === 0,
  date: new Date().toISOString(),
};
writeFileSync(join(OUT, 'typenquiz.json'), JSON.stringify(result, null, 1) + '\n');
console.log(`\n${result.passed ? 'PASSED' : 'FAILED'}: ${steps.filter((s) => s.ok).length}/${steps.length} steps; API errors: ${apiFailures.length}`);
if (apiFailures.length) console.log(apiFailures.join('\n'));
process.exit(result.passed ? 0 : 1);
