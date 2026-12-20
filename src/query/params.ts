/** Collects positional SQL parameters ($1, $2, …) while a statement is being built. */
export class Params {
  readonly values: unknown[] = [];

  /** A plain value (text, number, text[] …). */
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  /** A JSON value, compared as jsonb. */
  json(value: unknown): string {
    return `${this.add(JSON.stringify(value))}::jsonb`;
  }

  /** A dotted field path ("address.city") as a text[] for the #> operator. */
  path(field: string): string {
    return `${this.add(splitPath(field))}::text[]`;
  }
}

export class QueryError extends Error {
  readonly status = 400;
}

const SEGMENT = /^[A-Za-z0-9_\-]+$/;

export function splitPath(field: string): string[] {
  const parts = field.split('.');
  if (parts.length === 0 || parts.length > 8 || parts.some((p) => !SEGMENT.test(p))) {
    throw new QueryError(`Invalid field name: ${JSON.stringify(field)}`);
  }
  return parts;
}
