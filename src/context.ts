/** Who is calling. "service" bypasses entity rules, like asServiceRole on Base44. */
export type Caller =
  | { kind: 'anon' }
  | { kind: 'user'; user: UserRecord }
  | { kind: 'service'; onBehalfOf: UserRecord | null };

export interface UserRecord {
  id: string;
  email: string;
  role: string;
  full_name: string | null;
  [key: string]: unknown;
}

/** The user an operation acts for (service calls may act on behalf of a user). */
export function actingUser(c: Caller): UserRecord | null {
  if (c.kind === 'user') return c.user;
  if (c.kind === 'service') return c.onBehalfOf;
  return null;
}
