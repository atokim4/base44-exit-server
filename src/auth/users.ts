/**
 * App users. A user is a record of the built-in "User" entity (so entities.User.list/filter
 * work under rules); password hashes and token versions live in b44_credentials.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Caller, UserRecord } from '../context.ts';
import type { Db } from '../db/db.ts';
import type { EntitySchema } from '../entities/schema.ts';
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from '../http/errors.ts';
import { newId } from '../ids.ts';
import type { Mailer } from '../integrations/mailer.ts';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './password.ts';
import { signToken, verifyToken } from './tokens.ts';

const ADMIN_ONLY = { write: { user_condition: { role: 'admin' } } };

/**
 * Built-in User entity rules, used when the export has no User schema with its own rls:
 * admins see everyone, a user sees only themselves, and identity fields are admin-only.
 */
export const DEFAULT_USER_SCHEMA: EntitySchema = {
  name: 'User',
  properties: {
    email: { type: 'string', rls: ADMIN_ONLY },
    role: { type: 'string', rls: ADMIN_ONLY },
    _app_role: { type: 'string', rls: ADMIN_ONLY },
    disabled: { type: ['boolean', 'null'], rls: ADMIN_ONLY },
    is_verified: { type: 'boolean', rls: ADMIN_ONLY },
    is_service: { type: 'boolean', rls: ADMIN_ONLY },
    app_id: { type: 'string', rls: ADMIN_ONLY },
    full_name: { type: ['string', 'null'] },
  },
  required: [],
  rls: {
    create: { user_condition: { role: 'admin' } },
    read: { $or: [{ user_condition: { role: 'admin' } }, { id: '{{user.id}}' }] },
    update: { $or: [{ user_condition: { role: 'admin' } }, { id: '{{user.id}}' }] },
    delete: { user_condition: { role: 'admin' } },
  },
};

/** Merges an exported User schema (custom fields) with the protected built-in fields and rules. */
export function userSchema(exported: EntitySchema | undefined): EntitySchema {
  if (!exported) return DEFAULT_USER_SCHEMA;
  return {
    name: 'User',
    properties: { ...exported.properties, ...DEFAULT_USER_SCHEMA.properties },
    required: [],
    rls: Object.keys(exported.rls).length ? exported.rls : DEFAULT_USER_SCHEMA.rls,
  };
}

export interface AuthOptions {
  db: Db;
  appId: string;
  secret: string;
  serviceToken?: string;
  tokenTtlSeconds: number;
  /** Users must confirm an emailed code before they can log in. */
  requireEmailVerification: boolean;
  /** First account registered becomes admin (handy for a fresh install). */
  firstUserIsAdmin: boolean;
  publicRegistration: boolean;
  mailer: Mailer;
  appName: string;
  appUrl: string;
  now?: () => Date;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Failed logins and code/reset requests per key, in memory: 10 per 15 minutes. */
class Attempts {
  private readonly hits = new Map<string, number[]>();
  private readonly max = 10;
  private readonly windowMs = 15 * 60_000;
  check(key: string, now: number): void {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, recent);
    if (recent.length >= this.max) throw new HttpError(429, 'Too many attempts, try again in a few minutes', 'rate_limited');
  }
  record(key: string, now: number): void {
    this.hits.set(key, [...(this.hits.get(key) ?? []), now]);
    if (this.hits.size > 50_000) this.hits.clear(); // bounded memory under a flood
  }
}
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function normEmail(v: unknown): string {
  if (typeof v !== 'string' || !EMAIL.test(v.trim()) || v.length > 254) throw badRequest('A valid email is required');
  return v.trim().toLowerCase();
}

export class Users {
  private readonly o: AuthOptions;
  private readonly attempts = new Attempts();
  constructor(o: AuthOptions) {
    this.o = o;
  }

  private now() {
    return this.o.now ? this.o.now() : new Date();
  }

  async byId(id: string): Promise<UserRecord | null> {
    const r = await this.o.db.query<{ data: UserRecord }>(`SELECT data FROM b44_records WHERE app_id = $1 AND entity = 'User' AND id = $2`, [this.o.appId, id]);
    return r.rows[0]?.data ?? null;
  }

  async byEmail(email: string): Promise<UserRecord | null> {
    const r = await this.o.db.query<{ data: UserRecord }>(
      `SELECT data FROM b44_records WHERE app_id = $1 AND entity = 'User' AND lower(data->>'email') = $2`,
      [this.o.appId, email.toLowerCase()],
    );
    return r.rows[0]?.data ?? null;
  }

  private async tokenVersion(userId: string): Promise<number> {
    const r = await this.o.db.query<{ token_version: number }>(`SELECT token_version FROM b44_credentials WHERE app_id = $1 AND user_id = $2`, [this.o.appId, userId]);
    return r.rows[0]?.token_version ?? 0;
  }

  async issueToken(user: UserRecord): Promise<string> {
    return signToken(this.o.secret, { sub: user.id, app: this.o.appId, ver: await this.tokenVersion(user.id) }, this.o.tokenTtlSeconds, this.now().getTime());
  }

  /** Resolves the Authorization / on-behalf-of headers into a caller. Throws 401 on a bad token. */
  async resolve(authorization: string | undefined, onBehalfOf: string | undefined): Promise<Caller> {
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!token) return { kind: 'anon' };
    if (this.o.serviceToken && sameSecret(token, this.o.serviceToken)) {
      const obo = onBehalfOf?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
      return { kind: 'service', onBehalfOf: obo ? await this.userFromToken(obo) : null };
    }
    return { kind: 'user', user: await this.userFromToken(token) };
  }

  private async userFromToken(token: string): Promise<UserRecord> {
    const claims = verifyToken(this.o.secret, token, this.now().getTime());
    if (!claims || claims.app !== this.o.appId) throw unauthorized('Invalid or expired token');
    const user = await this.byId(claims.sub);
    if (!user || user.disabled) throw unauthorized('Invalid or expired token');
    if ((await this.tokenVersion(user.id)) !== claims.ver) throw unauthorized('Session was revoked');
    return user;
  }

  private async createUser(email: string, fields: { full_name?: string | null; role?: string; is_verified: boolean; password?: string }): Promise<UserRecord> {
    const ts = this.now().toISOString();
    return this.o.db.tx(async (db) => {
      // serialize registrations per app so "first user is admin" holds under concurrency
      await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`b44-users:${this.o.appId}`]);
      const existing = await db.query(`SELECT 1 FROM b44_records WHERE app_id = $1 AND entity = 'User' AND lower(data->>'email') = $2`, [this.o.appId, email]);
      if (existing.rowCount) throw conflict('A user with this email already exists');
      let role = fields.role ?? 'user';
      if (!fields.role && this.o.firstUserIsAdmin) {
        const any = await db.query(`SELECT 1 FROM b44_records WHERE app_id = $1 AND entity = 'User' LIMIT 1`, [this.o.appId]);
        if (!any.rowCount) role = 'admin';
      }
      const user: UserRecord = {
        id: newId(this.now().getTime()),
        email,
        full_name: fields.full_name ?? null,
        role,
        _app_role: role,
        disabled: null,
        is_verified: fields.is_verified,
        is_service: false,
        app_id: this.o.appId,
        created_date: ts,
        updated_date: ts,
        created_by: email,
        created_by_id: null,
        is_sample: false,
      };
      user.created_by_id = user.id;
      await db.query(`INSERT INTO b44_records (app_id, entity, id, data) VALUES ($1, 'User', $2, $3::jsonb)`, [this.o.appId, user.id, JSON.stringify(user)]);
      await db.query(`INSERT INTO b44_credentials (app_id, user_id, password_hash) VALUES ($1, $2, $3)`, [
        this.o.appId,
        user.id,
        fields.password ? await hashPassword(fields.password) : null,
      ]);
      return user;
    });
  }

  async register(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.o.publicRegistration) throw forbidden('Registration is closed for this app');
    const email = normEmail(body.email);
    const policy = checkPasswordPolicy(body.password);
    if (policy) throw badRequest(policy);
    const fullName = typeof body.full_name === 'string' ? body.full_name.slice(0, 200) : null;
    const user = await this.createUser(email, { full_name: fullName, is_verified: !this.o.requireEmailVerification, password: body.password as string });
    if (this.o.requireEmailVerification) {
      await this.sendOtp(user);
      return { message: 'Verification code sent', email, requires_verification: true };
    }
    return { access_token: await this.issueToken(user), user };
  }

  private async sendOtp(user: UserRecord): Promise<void> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expires = new Date(this.now().getTime() + 15 * 60_000);
    await this.o.db.query(`UPDATE b44_credentials SET otp_hash = $3, otp_expires = $4 WHERE app_id = $1 AND user_id = $2`, [
      this.o.appId,
      user.id,
      sha256(`${user.id}:${code}`),
      expires,
    ]);
    await this.o.mailer.send({
      to: user.email,
      subject: `${this.o.appName}: your verification code`,
      text: `Your verification code is ${code}. It expires in 15 minutes.`,
    });
  }

  async resendOtp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const email = normEmail(body.email);
    this.attempts.check(`mail:${email}`, this.now().getTime());
    this.attempts.record(`mail:${email}`, this.now().getTime());
    const user = await this.byEmail(email);
    if (user && !user.is_verified) await this.sendOtp(user);
    return { message: 'If the account exists, a new code was sent' };
  }

  async verifyOtp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const email = normEmail(body.email);
    const now = this.now().getTime();
    this.attempts.check(`otp:${email}`, now);
    const user = await this.byEmail(email);
    const code = typeof body.otp_code === 'string' ? body.otp_code.trim() : '';
    this.attempts.record(`otp:${email}`, now);
    if (!user || !code) throw badRequest('Invalid or expired code');
    const r = await this.o.db.query<{ ok: boolean }>(
      `UPDATE b44_credentials SET otp_hash = NULL, otp_expires = NULL
       WHERE app_id = $1 AND user_id = $2 AND otp_hash = $3 AND otp_expires > $4 RETURNING true AS ok`,
      [this.o.appId, user.id, sha256(`${user.id}:${code}`), this.now()],
    );
    if (!r.rowCount) throw badRequest('Invalid or expired code');
    const verified = await this.patchUser(user.id, { is_verified: true });
    return { access_token: await this.issueToken(verified), user: verified };
  }

  async login(body: Record<string, unknown>): Promise<{ access_token: string; user: UserRecord }> {
    const email = normEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const now = this.now().getTime();
    this.attempts.check(`login:${email}`, now);
    const user = await this.byEmail(email);
    const r = user
      ? await this.o.db.query<{ password_hash: string | null }>(`SELECT password_hash FROM b44_credentials WHERE app_id = $1 AND user_id = $2`, [this.o.appId, user.id])
      : null;
    // verify even for unknown emails so timing does not reveal which accounts exist
    const ok = await verifyPassword(password, r?.rows[0]?.password_hash ?? 'scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    if (!user || !ok || user.disabled) {
      this.attempts.record(`login:${email}`, now);
      throw unauthorized('Invalid email or password');
    }
    if (!user.is_verified) throw new HttpError(403, 'Please verify your email first', 'email_not_verified');
    return { access_token: await this.issueToken(user), user };
  }

  async patchUser(id: string, patch: Record<string, unknown>): Promise<UserRecord> {
    const r = await this.o.db.query<{ data: UserRecord }>(
      `UPDATE b44_records SET data = data || $3::jsonb WHERE app_id = $1 AND entity = 'User' AND id = $2 RETURNING data`,
      [this.o.appId, id, JSON.stringify({ ...patch, updated_date: this.now().toISOString() })],
    );
    const u = r.rows[0]?.data;
    if (!u) throw notFound('User not found');
    return u;
  }

  private async bumpTokenVersion(userId: string): Promise<void> {
    await this.o.db.query(`UPDATE b44_credentials SET token_version = token_version + 1 WHERE app_id = $1 AND user_id = $2`, [this.o.appId, userId]);
  }

  async changePassword(caller: Caller, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (caller.kind !== 'user') throw unauthorized();
    if (body.user_id !== undefined && body.user_id !== caller.user.id) throw forbidden('You can only change your own password');
    const policy = checkPasswordPolicy(body.new_password);
    if (policy) throw badRequest(policy);
    const r = await this.o.db.query<{ password_hash: string | null }>(`SELECT password_hash FROM b44_credentials WHERE app_id = $1 AND user_id = $2`, [this.o.appId, caller.user.id]);
    if (!(await verifyPassword(String(body.current_password ?? ''), r.rows[0]?.password_hash))) throw badRequest('Current password is incorrect');
    await this.o.db.query(`UPDATE b44_credentials SET password_hash = $3 WHERE app_id = $1 AND user_id = $2`, [
      this.o.appId,
      caller.user.id,
      await hashPassword(body.new_password as string),
    ]);
    await this.bumpTokenVersion(caller.user.id);
    return { message: 'Password changed' };
  }

  async resetPasswordRequest(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const email = normEmail(body.email);
    this.attempts.check(`mail:${email}`, this.now().getTime());
    this.attempts.record(`mail:${email}`, this.now().getTime());
    const user = await this.byEmail(email);
    if (user && !user.disabled) {
      const token = randomBytes(24).toString('base64url');
      await this.o.db.query(`UPDATE b44_credentials SET reset_hash = $3, reset_expires = $4 WHERE app_id = $1 AND user_id = $2`, [
        this.o.appId,
        user.id,
        sha256(token),
        new Date(this.now().getTime() + 60 * 60_000),
      ]);
      const link = `${this.o.appUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
      await this.o.mailer.send({
        to: user.email,
        subject: `${this.o.appName}: reset your password`,
        text: `Use this link within one hour to set a new password:\n${link}\n\nIf you did not ask for this, ignore this email.`,
      });
    }
    return { message: 'If the account exists, a reset email was sent' };
  }

  async resetPassword(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const token = typeof body.reset_token === 'string' ? body.reset_token : '';
    const policy = checkPasswordPolicy(body.new_password);
    if (policy) throw badRequest(policy);
    const r = await this.o.db.query<{ user_id: string }>(
      `UPDATE b44_credentials SET password_hash = $3, reset_hash = NULL, reset_expires = NULL, token_version = token_version + 1
       WHERE app_id = $1 AND reset_hash = $2 AND reset_expires > $4 RETURNING user_id`,
      [this.o.appId, sha256(token), await hashPassword(body.new_password as string), this.now()],
    );
    if (!r.rowCount) throw badRequest('Invalid or expired reset link');
    return { message: 'Password reset' };
  }

  /** inviteUser(email, role): creates the account without a password and emails a set-password link. */
  async invite(caller: Caller, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const isAdmin = caller.kind === 'service' || (caller.kind === 'user' && caller.user.role === 'admin');
    if (!isAdmin) throw forbidden('Only admins can invite users');
    const email = normEmail(body.user_email);
    const role = body.role === 'admin' ? 'admin' : 'user';
    const existing = await this.byEmail(email);
    if (!existing) await this.createUser(email, { role, is_verified: true });
    await this.resetPasswordRequest({ email });
    return { message: 'Invitation sent', email };
  }

  /** Finds or creates the user for a verified Google identity. */
  async fromGoogle(email: string, name: string | null): Promise<UserRecord> {
    const existing = await this.byEmail(email);
    if (existing) {
      if (existing.disabled) throw forbidden('This account is disabled');
      return existing.is_verified ? existing : this.patchUser(existing.id, { is_verified: true });
    }
    if (!this.o.publicRegistration) throw forbidden('Registration is closed for this app');
    return this.createUser(email, { full_name: name, is_verified: true });
  }
}
