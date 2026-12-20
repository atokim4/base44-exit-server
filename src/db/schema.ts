import type { Db } from './db.ts';

/**
 * Records of every entity live in one table as flat jsonb documents, the shape the SDK
 * returns (id, created_date, updated_date, created_by, created_by_id, …custom fields).
 * Users are records of the built-in "User" entity; password hashes are kept apart.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS b44_records (
  app_id        text        NOT NULL,
  entity        text        NOT NULL,
  id            text        NOT NULL,
  data          jsonb       NOT NULL,
  PRIMARY KEY (app_id, entity, id)
);
CREATE INDEX IF NOT EXISTS b44_records_data_gin ON b44_records USING gin (data jsonb_path_ops);
CREATE INDEX IF NOT EXISTS b44_records_created ON b44_records (app_id, entity, (data->>'created_date'));
CREATE UNIQUE INDEX IF NOT EXISTS b44_users_email ON b44_records (app_id, lower(data->>'email')) WHERE entity = 'User';

CREATE TABLE IF NOT EXISTS b44_credentials (
  app_id        text        NOT NULL,
  user_id       text        NOT NULL,
  password_hash text,
  token_version integer     NOT NULL DEFAULT 0,
  reset_hash    text,
  reset_expires timestamptz,
  otp_hash      text,
  otp_expires   timestamptz,
  PRIMARY KEY (app_id, user_id)
);

CREATE TABLE IF NOT EXISTS b44_files (
  app_id        text        NOT NULL,
  key           text        NOT NULL,
  private       boolean     NOT NULL,
  content_type  text        NOT NULL,
  size          bigint      NOT NULL,
  owner_id      text,
  created_date  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, key)
);

CREATE TABLE IF NOT EXISTS b44_events (
  app_id        text        NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  user_id       text,
  event         jsonb       NOT NULL
);
`;

export async function migrate(db: Db): Promise<void> {
  await db.query(SCHEMA_SQL);
}
