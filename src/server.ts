/** Wires config, database, schemas and routes into one Hono app. */
import { Users, userSchema } from './auth/users.ts';
import { createApp } from './app.ts';
import type { Config } from './config.ts';
import type { Db } from './db/db.ts';
import { migrate } from './db/schema.ts';
import { loadSchemas, type EntitySchema } from './entities/schema.ts';
import { EntityStore } from './entities/store.ts';
import { randomBytes } from 'node:crypto';
import { mountFunctions } from './functions/routes.ts';
import { loadFunctions, type LoadedFunctions } from './functions/runtime.ts';
import { mountCore, mountFiles } from './integrations/core.ts';
import { MemoryMailer, SmtpMailer, type Mailer } from './integrations/mailer.ts';
import { LocalFileStore, S3FileStore, type FileStore } from './integrations/storage.ts';

export interface ServerParts {
  config: Config;
  db: Db;
  mailer?: Mailer;
  files?: FileStore;
  /** Root used to resolve npm packages for functions (defaults to the current directory). */
  serverRoot?: string;
  schemas?: Map<string, EntitySchema>;
  now?: () => Date;
}

export async function buildServer(parts: ServerParts) {
  const { config, db } = parts;
  await migrate(db);
  const schemas = parts.schemas ?? (config.entitiesDir ? loadSchemas(config.entitiesDir) : new Map<string, EntitySchema>());
  schemas.set('User', userSchema(schemas.get('User')));
  const mailer = parts.mailer ?? (config.smtp ? new SmtpMailer(config.smtp) : new MemoryMailer());
  const files = parts.files ?? (config.s3 ? new S3FileStore(config.s3) : new LocalFileStore(config.filesDir));
  // functions need a service token for asServiceRole; without one configured, use a per-process secret
  const serviceToken = config.serviceToken ?? `svc_${randomBytes(32).toString('base64url')}`;
  const functions: LoadedFunctions = config.functionsDir
    ? await loadFunctions(config.functionsDir, parts.serverRoot ?? process.cwd())
    : { handlers: new Map(), failed: new Map() };
  const now = parts.now;
  const store = new EntityStore({ db, appId: config.appId, schemas, strictEntities: config.strictEntities, now });
  const users = new Users({
    db,
    appId: config.appId,
    secret: config.jwtSecret,
    serviceToken,
    tokenTtlSeconds: config.tokenTtlSeconds,
    requireEmailVerification: config.requireEmailVerification,
    firstUserIsAdmin: config.firstUserIsAdmin,
    publicRegistration: config.publicRegistration,
    mailer,
    appName: config.appName,
    appUrl: config.appUrl,
    now,
  });
  const app = createApp({
    config,
    store,
    users,
    extend: (api) => {
      mountCore(api, {
        appId: config.appId,
        serverUrl: config.serverUrl,
        secret: config.jwtSecret,
        db,
        files,
        mailer,
        llm: config.llm,
        maxUploadBytes: config.maxUploadBytes,
        integrationAccess: config.integrationAccess,
        emailAnyRecipient: config.emailAnyRecipient,
        rateLimitPerMinute: config.rateLimitPerMinute,
      });
      mountFunctions(api, functions, {
        appId: config.appId,
        internalUrl: config.internalUrl,
        serviceToken,
        timeoutMs: config.functionTimeoutMs,
        maxBodyBytes: 10 * 1024 * 1024,
      });
    },
    root: (app) => mountFiles(app, { files, secret: config.jwtSecret }),
  });
  return { app, store, users, mailer, schemas, files, functions };
}
