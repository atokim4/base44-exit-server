/** Server settings, read from environment variables (see .env.example). */
export interface Config {
  appId: string;
  appName: string;
  /** Public URL of the frontend, used in reset/invite links and Google redirects. */
  appUrl: string;
  /** Public URL of this server (Google OAuth redirect_uri is built from it). */
  serverUrl: string;
  databaseUrl: string;
  entitiesDir: string | null;
  jwtSecret: string;
  serviceToken: string | undefined;
  tokenTtlSeconds: number;
  publicSettings: string;
  requireEmailVerification: boolean;
  firstUserIsAdmin: boolean;
  publicRegistration: boolean;
  strictEntities: boolean;
  corsOrigins: string[];
  port: number;
  google: { clientId: string; clientSecret: string; authUrl?: string; tokenUrl?: string; hostedDomains?: string[] } | null;
  /** Built frontend (vite build output) to serve from this server, same origin as the API. */
  staticDir: string | null;
  filesDir: string;
  s3: { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string } | null;
  maxUploadBytes: number;
  llm: { baseUrl: string; apiKey?: string; model: string; imageModel?: string; timeoutMs: number; jsonMode: 'json_schema' | 'json_object' } | null;
  smtp: { url: string; from: string } | null;
  integrationAccess: 'user' | 'anyone';
  emailAnyRecipient: boolean;
  rateLimitPerMinute: number;
  functionsDir: string | null;
  functionTimeoutMs: number;
  /** How functions reach this server (their SDK calls go here); default: the origin the request came in on. */
  internalUrl: string | null;
}

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Missing required setting ${k} (see .env.example)`);
    return v;
  };
  const jwtSecret = need('JWT_SECRET');
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const port = Number(env.PORT ?? 8787);
  return {
    appId: need('APP_ID'),
    appName: env.APP_NAME ?? 'My app',
    appUrl: env.APP_URL ?? 'http://localhost:5173',
    serverUrl: env.SERVER_URL ?? `http://localhost:${port}`,
    databaseUrl: need('DATABASE_URL'),
    entitiesDir: env.ENTITIES_DIR || null,
    jwtSecret,
    serviceToken: env.SERVICE_TOKEN || undefined,
    tokenTtlSeconds: Number(env.TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 7),
    publicSettings: env.PUBLIC_SETTINGS ?? 'public_with_login',
    requireEmailVerification: bool(env.REQUIRE_EMAIL_VERIFICATION, false),
    firstUserIsAdmin: bool(env.FIRST_USER_IS_ADMIN, true),
    publicRegistration: bool(env.PUBLIC_REGISTRATION, true),
    // with an export's schemas loaded, names outside them are refused (no ad-hoc collections)
    strictEntities: bool(env.STRICT_ENTITIES, Boolean(env.ENTITIES_DIR)),
    corsOrigins: (env.CORS_ORIGINS ?? env.APP_URL ?? 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
    port,
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            clientId: env.GOOGLE_CLIENT_ID,
            clientSecret: env.GOOGLE_CLIENT_SECRET,
            authUrl: env.GOOGLE_AUTH_URL || undefined,
            tokenUrl: env.GOOGLE_TOKEN_URL || undefined,
            hostedDomains: env.GOOGLE_HOSTED_DOMAINS ? env.GOOGLE_HOSTED_DOMAINS.split(',').map((s) => s.trim()) : undefined,
          }
        : null,
    staticDir: env.STATIC_DIR || null,
    filesDir: env.FILES_DIR || '.data/files',
    s3:
      env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY
        ? { endpoint: env.S3_ENDPOINT, bucket: env.S3_BUCKET, region: env.S3_REGION || 'auto', accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
        : null,
    maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024,
    llm:
      env.LLM_BASE_URL && env.LLM_MODEL
        ? {
            baseUrl: env.LLM_BASE_URL,
            apiKey: env.LLM_API_KEY || undefined,
            model: env.LLM_MODEL,
            imageModel: env.LLM_IMAGE_MODEL || undefined,
            timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 120_000),
            jsonMode: env.LLM_JSON_MODE === 'json_object' ? 'json_object' : 'json_schema',
          }
        : null,
    smtp: env.SMTP_URL ? { url: env.SMTP_URL, from: env.SMTP_FROM || 'no-reply@localhost' } : null,
    integrationAccess: env.INTEGRATION_ACCESS === 'anyone' ? 'anyone' : 'user',
    emailAnyRecipient: bool(env.EMAIL_ANY_RECIPIENT, false),
    rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE ?? 30),
    functionsDir: env.FUNCTIONS_DIR || null,
    functionTimeoutMs: Number(env.FUNCTION_TIMEOUT_MS ?? 60_000),
    internalUrl: env.INTERNAL_URL || null,
  };
}
