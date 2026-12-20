import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Db } from '../db/db.ts';
import type { EntitySchema } from '../entities/schema.ts';
import { csvToRecords, toUserRecords } from './csv.ts';

export interface ImportSummary {
  entity: string;
  file: string;
  rows: number;
  keptIds: number;
  newIds: number;
}

const ENTITY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Base44 names exports like "Task.csv" or "Task_export.csv"; the entity is the first word. */
export function entityFromFile(file: string): string | null {
  const m = /^([A-Za-z][A-Za-z0-9_]*?)(?:[_\- ]export.*)?$/i.exec(basename(file, extname(file)));
  return m && ENTITY.test(m[1]!) ? m[1]! : null;
}

export async function importCsvFile(db: Db, appId: string, entity: string, file: string, schema: EntitySchema | undefined, dryRun = false): Promise<ImportSummary> {
  const { records, keptIds, newIds } = csvToRecords(readFileSync(file, 'utf8'), schema);
  const rows = entity === 'User' ? toUserRecords(records, appId) : records;
  if (!dryRun) {
    await db.tx(async (tx) => {
      for (const r of rows) {
        await tx.query(
          `INSERT INTO b44_records (app_id, entity, id, data) VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (app_id, entity, id) DO UPDATE SET data = EXCLUDED.data`,
          [appId, entity, r.id, JSON.stringify(r)],
        );
        if (entity === 'User') {
          await tx.query(`INSERT INTO b44_credentials (app_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [appId, r.id]);
        }
      }
    });
  }
  return { entity, file, rows: rows.length, keptIds, newIds };
}

/** Imports every *.csv in a folder, User first so owner ids line up. */
export async function importCsvDir(db: Db, appId: string, dir: string, schemas: Map<string, EntitySchema>, dryRun = false): Promise<ImportSummary[]> {
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csv'));
  const jobs = files
    .map((f) => ({ file: join(dir, f), entity: entityFromFile(f) }))
    .filter((j): j is { file: string; entity: string } => j.entity !== null)
    .sort((a, b) => (a.entity === 'User' ? -1 : b.entity === 'User' ? 1 : a.entity.localeCompare(b.entity)));
  const out: ImportSummary[] = [];
  for (const j of jobs) out.push(await importCsvFile(db, appId, j.entity, j.file, schemas.get(j.entity), dryRun));
  return out;
}
