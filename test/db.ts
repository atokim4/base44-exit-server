import pg from 'pg';
import { inject } from 'vitest';
import { pgDb, type Db } from '../src/db/db.ts';
import { migrate } from '../src/db/schema.ts';

/** A fresh, migrated database for one test file. */
export async function freshDb(): Promise<Db> {
  const base = inject('pgUrl');
  const name = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: `${base}/postgres` });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const db = pgDb(`${base}/${name}`);
  await migrate(db);
  return db;
}
