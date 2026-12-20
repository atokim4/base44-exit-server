/** base44-exit-server [serve] | import <folder|file.csv> [--entity Name] [--dry-run] */
import { statSync } from 'node:fs';
import { configFromEnv } from './config.ts';
import { pgDb } from './db/db.ts';
import { migrate } from './db/schema.ts';
import { loadSchemas } from './entities/schema.ts';
import { entityFromFile, importCsvDir, importCsvFile } from './import/run.ts';

const [cmd = 'serve', ...rest] = process.argv.slice(2);

if (cmd === 'serve') {
  await import('./main.ts');
} else if (cmd === 'import') {
  const target = rest.find((a) => !a.startsWith('--'));
  const dry = rest.includes('--dry-run');
  const ei = rest.indexOf('--entity');
  if (!target) {
    console.error('usage: base44-exit-server import <folder-with-csv-files | file.csv> [--entity Name] [--dry-run]');
    process.exit(2);
  }
  const config = configFromEnv();
  const db = pgDb(config.databaseUrl);
  await migrate(db);
  const schemas = config.entitiesDir ? loadSchemas(config.entitiesDir) : new Map();
  const forced = ei >= 0 ? rest[ei + 1] : undefined;
  if (!statSync(target).isDirectory() && !(forced ?? entityFromFile(target))) {
    console.error('Cannot tell the entity from the file name; pass --entity Name');
    process.exit(2);
  }
  try {
    const results = statSync(target).isDirectory()
      ? await importCsvDir(db, config.appId, target, schemas, dry)
      : [await importCsvFile(db, config.appId, (ei >= 0 ? rest[ei + 1] : entityFromFile(target)) ?? '', target, schemas.get(rest[ei + 1] ?? ''), dry)];
    for (const r of results) console.log(`${dry ? '[dry run] ' : ''}${r.entity}: ${r.rows} rows (${r.keptIds} kept ids, ${r.newIds} new ids) from ${r.file}`);
  } finally {
    await db.close();
  }
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(2);
}
