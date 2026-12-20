import { serve } from '@hono/node-server';
import { configFromEnv } from './config.ts';
import { pgDb } from './db/db.ts';
import { buildServer } from './server.ts';

const config = configFromEnv();
if (!config.smtp) console.warn('[base44-exit-server] SMTP_URL is not set: codes, reset links and SendEmail are kept in memory, not delivered');
if (!config.llm) console.warn('[base44-exit-server] LLM_BASE_URL/LLM_MODEL not set: InvokeLLM answers 501');
const db = pgDb(config.databaseUrl);
const { app, schemas, functions } = await buildServer({ config, db });
for (const [name, why] of functions.failed) console.warn(`[base44-exit-server] function ${name} not loaded: ${why}`);
const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`[base44-exit-server] app ${config.appId}: ${schemas.size} entities, ${functions.handlers.size} functions, listening on :${info.port}`);
});
const stop = () => server.close(() => db.close().then(() => process.exit(0)));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
