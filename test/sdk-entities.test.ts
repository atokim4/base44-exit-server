import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './harness.ts';

type S = Awaited<ReturnType<typeof startServer>>;
let s: S;
let admin: Awaited<ReturnType<S['user']>>;
let alice: Awaited<ReturnType<S['user']>>;
let bob: Awaited<ReturnType<S['user']>>;

beforeAll(async () => {
  s = await startServer();
  admin = await s.user('admin@example.com'); // first user becomes admin
  alice = await s.user('alice@example.com');
  bob = await s.user('bob@example.com');
});
afterAll(() => s.close());

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { status?: number }).status;
  }
};

describe('auth through the unmodified SDK', () => {
  it('me() returns the logged-in user with Base44 user fields', async () => {
    const me = await alice.client.auth.me();
    expect(me).toMatchObject({ email: 'alice@example.com', role: 'user', is_verified: true, is_service: false });
    expect(me.id).toMatch(/^[0-9a-f]{24}$/);
    expect((await admin.client.auth.me()).role).toBe('admin');
  });
  it('rejects a wrong password with 401 and anonymous me() with 401', async () => {
    expect(await status(s.client().auth.loginViaEmailPassword('alice@example.com', 'wrong password!'))).toBe(401);
    expect(await status(s.client().auth.me())).toBe(401);
    expect(await s.client().auth.isAuthenticated()).toBe(false);
  });
  it('updateMe changes custom fields but not the role', async () => {
    const u = await alice.client.auth.updateMe({ full_name: 'Alice A', theme: 'dark' });
    expect(u).toMatchObject({ full_name: 'Alice A', theme: 'dark' });
    expect(await status(alice.client.auth.updateMe({ role: 'admin' }))).toBe(403);
    expect((await alice.client.auth.me()).role).toBe('user');
  });
});

describe('entities CRUD with owner rules', () => {
  it('create/get/update/delete own records', async () => {
    const t = await alice.client.entities.Task.create({ title: 'Write tests', priority: 2, tags: ['dev'] });
    expect(t).toMatchObject({ title: 'Write tests', status: 'open', created_by: 'alice@example.com' });
    expect(typeof t.created_date).toBe('string');
    expect(await alice.client.entities.Task.get(t.id)).toMatchObject({ id: t.id });
    const u = await alice.client.entities.Task.update(t.id, { status: 'done' });
    expect(u.status).toBe('done');
    expect(u.title).toBe('Write tests');
    expect(await alice.client.entities.Task.delete(t.id)).toEqual({ success: true });
    expect(await status(alice.client.entities.Task.get(t.id))).toBe(404);
  });

  it('REJECTS anonymous writes', async () => {
    const anon = s.client();
    expect(await status(anon.entities.Task.create({ title: 'anon' }))).toBe(403);
    expect(await status(anon.entities.Post.create({ body: 'anon' }))).toBe(403);
    expect(await anon.entities.Task.list()).toEqual([]); // denied reads are empty, not errors
  });

  it('REJECTS cross-user writes and hides other users rows', async () => {
    const t = await alice.client.entities.Task.create({ title: 'private' });
    const p = await alice.client.entities.Post.create({ body: 'public post' });
    expect(await status(bob.client.entities.Task.update(t.id, { title: 'hacked' }))).toBe(404); // not readable -> 404
    expect(await status(bob.client.entities.Task.delete(t.id))).toBe(404);
    expect(await status(bob.client.entities.Post.update(p.id, { body: 'hacked' }))).toBe(403); // readable -> 403
    expect(await status(bob.client.entities.Post.delete(p.id))).toBe(403);
    expect(await bob.client.entities.Task.filter({ title: 'private' })).toEqual([]);
    expect(await bob.client.entities.Task.count({})).toBe(0);
    expect((await bob.client.entities.Task.deleteMany({ title: 'private' })).deleted).toBe(0);
    expect((await bob.client.entities.Post.updateMany({ body: 'public post' }, { $set: { body: 'x' } })).updated).toBe(0);
    expect((await alice.client.entities.Task.get(t.id)).title).toBe('private');
    expect((await alice.client.entities.Post.get(p.id)).body).toBe('public post');
    // admin can read and delete via user_condition, but not update (rule is owner-only)
    expect((await admin.client.entities.Task.get(t.id)).id).toBe(t.id);
    expect(await status(admin.client.entities.Task.update(t.id, { title: 'admin edit' }))).toBe(403);
  });

  it('cannot forge created_by_id or other server fields', async () => {
    const t = await bob.client.entities.Task.create({ title: 'mine', created_by_id: 'someone-else', id: 'x', created_by: 'alice@example.com' });
    expect(t.created_by_id).toBe((await bob.client.auth.me()).id);
    expect(t.created_by).toBe('bob@example.com');
    expect(t.id).not.toBe('x');
  });

  it('service role bypasses rules', async () => {
    const svc = s.service();
    const all = await svc.entities.Task.list();
    expect(all.length).toBeGreaterThanOrEqual(2);
  });
});

describe('queries, sorting and pages', () => {
  beforeAll(async () => {
    await alice.client.entities.Post.bulkCreate(
      Array.from({ length: 25 }, (_, i) => ({ body: `post ${i}`, score: i % 7, category: ['a', 'b', 'c'][i % 3] })),
    );
  });
  it('filter with operators, sort, limit, skip, fields', async () => {
    const top: any[] = await bob.client.entities.Post.filter({ score: { $gte: 5 }, category: { $in: ['a', 'b'] } }, '-score', 3, 0, ['body', 'score']);
    expect(top.length).toBe(3);
    expect(top.map((p: any) => p.score)).toEqual([6, 6, 5]);
    expect(Object.keys(top[0]).sort()).toEqual(['body', 'id', 'score']);
    const skipped = await bob.client.entities.Post.filter({ score: { $gte: 5 }, category: { $in: ['a', 'b'] } }, '-score', 2, 1);
    expect(skipped[0].id).toBe(top[1].id);
  });
  it('cursor pages walk every record exactly once', async () => {
    const seen: string[] = [];
    let page = await bob.client.entities.Post.list({ sort: 'score', limit: 4 });
    seen.push(...page.items.map((p: any) => p.id));
    while (page.has_more) {
      page = await bob.client.entities.Post.list({ cursor: page.next_cursor, sort: 'score', limit: 4 });
      seen.push(...page.items.map((p: any) => p.id));
    }
    const all = await bob.client.entities.Post.list('score');
    expect(seen).toEqual(all.map((p: any) => p.id));
    expect(new Set(seen).size).toBe(seen.length);
  });
  it('distinct values', async () => {
    const d = await bob.client.entities.Post.filter({ body: { $regex: '^post' } }, { distinct: 'category' });
    expect(d.items).toEqual(['a', 'b', 'c']);
  });
  it('count and aggregate', async () => {
    expect(await bob.client.entities.Post.count({ category: 'a' })).toBe(9);
    const { rows, truncated } = await bob.client.entities.Post.aggregate({ groupBy: 'category', sum: 'score', sort: '-sum_score', query: { body: { $regex: '^post' } } });
    expect(truncated).toBe(false);
    expect(rows[0]).toHaveProperty('category');
    expect(rows[0]).toHaveProperty('count');
    expect(rows.reduce((a: number, r) => a + (r.count as number), 0)).toBe(25);
    const dup = await bob.client.entities.Post.aggregate({ groupBy: 'score', having: { count: { $gt: 3 } } });
    expect(dup.rows.every((r) => r.count > 3)).toBe(true);
  });
  it('updateMany with operators and upsert by key', async () => {
    const r = await alice.client.entities.Post.updateMany({ category: 'c' }, { $inc: { score: 100 }, $set: { flagged: true } });
    expect(r).toEqual({ success: true, updated: 8, has_more: false });
    expect(await bob.client.entities.Post.count({ flagged: true, score: { $gte: 100 } })).toBe(8);
    const up = await alice.client.entities.Post.upsert(
      [{ body: 'post 0', score: -1 }, { body: 'brand new', score: 1 }],
      { key: 'body' },
    );
    expect(up.created).toBe(1);
    expect(up.updated).toBe(1);
  });
  it('bad queries are 400, not 500', async () => {
    expect(await status(bob.client.entities.Post.filter({ score: { $where: '1' } }))).toBe(400);
    expect(await status(bob.client.entities.Post.filter({ body: { $regex: '(' } }))).toBe(400);
  });
});

describe('field-level security', () => {
  it('hides salary from non-admins and rejects their writes to it', async () => {
    const e = await admin.client.entities.Employee.create({ name: 'Dana', salary: 5000, status: 'active' });
    expect(e.salary).toBe(5000);
    const seen = await alice.client.entities.Employee.get(e.id);
    expect(seen).not.toHaveProperty('salary');
    expect(await status(alice.client.entities.Employee.update(e.id, { salary: 1 }))).toBe(403);
    expect(await status(alice.client.entities.Employee.update(e.id, { status: 'fired' }))).toBe(403);
    expect((await alice.client.entities.Employee.update(e.id, { name: 'Dana B' })).name).toBe('Dana B');
    expect(await status(alice.client.entities.Employee.filter({ salary: { $gt: 4000 } }))).toBe(403); // no probing
    expect(await status(alice.client.entities.Employee.create({ name: 'x', salary: 9 }))).toBe(403);
  });
});
