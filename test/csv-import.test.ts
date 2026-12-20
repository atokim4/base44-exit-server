import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csvToRecords, parseCsv } from '../src/import/csv.ts';
import { entityFromFile, importCsvDir } from '../src/import/run.ts';
import { APP_ID, startServer, TEST_SCHEMAS } from './harness.ts';

describe('CSV parsing', () => {
  it('handles quotes, escaped quotes, embedded newlines, CRLF and a BOM', () => {
    expect(parseCsv('\ufeffa,b\r\n"x, y","he said ""hi"""\n"multi\nline",2\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'he said "hi"'],
      ['multi\nline', '2'],
    ]);
  });
  it('types values from the schema and keeps system fields', () => {
    const task = TEST_SCHEMAS.find((s) => s.name === 'Task')!;
    const { records, keptIds, newIds } = csvToRecords(
      'id,title,priority,tags,created_by_id,created_date\n' + 'abc123,Ship it,3,"[""a"",""b""]",u1,2025-11-02T10:00:00.000Z\n' + ',No id,,,,\n',
      task,
    );
    expect(records[0]).toMatchObject({ id: 'abc123', title: 'Ship it', priority: 3, tags: ['a', 'b'], created_by_id: 'u1', created_date: '2025-11-02T10:00:00.000Z' });
    expect(records[1]!.priority).toBeUndefined();
    expect(records[1]!.id).toMatch(/^[0-9a-f]{24}$/);
    expect([keptIds, newIds]).toEqual([1, 1]);
  });
  it('rejects ragged rows, duplicate ids and bad numbers with the line number', () => {
    const task = TEST_SCHEMAS.find((s) => s.name === 'Task')!;
    expect(() => csvToRecords('id,title\n1,a,extra\n', task)).toThrow(/line 2/);
    expect(() => csvToRecords('id,title\n1,a\n1,b\n', task)).toThrow(/repeats id/);
    expect(() => csvToRecords('title,priority\na,high\n', task)).toThrow(/not a number/);
  });
  it('reads the entity from Base44 export file names', () => {
    expect(entityFromFile('Task.csv')).toBe('Task');
    expect(entityFromFile('Task_export.csv')).toBe('Task');
    expect(entityFromFile('Order export (3).csv')).toBe('Order');
    expect(entityFromFile('../x.csv')).toBe('x');
  });
});

describe('migrating data keeps ownership working', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    s = await startServer();
  });
  afterAll(() => s.close());

  it('users keep their ids, so created_by_id rules still match after the move', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b44csv-'));
    writeFileSync(join(dir, 'User.csv'), 'id,email,full_name,role,created_date\n65a000000000000000000001,Ann@Example.com,Ann,admin,2025-01-01T00:00:00Z\n65a000000000000000000002,ben@example.com,Ben,user,2025-01-02T00:00:00Z\n');
    writeFileSync(
      join(dir, 'Task_export.csv'),
      'id,title,status,created_by,created_by_id\n' +
        '66b000000000000000000001,Ann task,open,ann@example.com,65a000000000000000000001\n' +
        '66b000000000000000000002,Ben task,done,ben@example.com,65a000000000000000000002\n',
    );
    const summary = await importCsvDir(s.db, APP_ID, dir, s.schemas);
    expect(summary.map((x) => [x.entity, x.rows])).toEqual([['User', 2], ['Task', 2]]);
    // Ben signs in for the first time: the account exists without a password, so he resets it
    const c = s.client();
    await c.auth.resetPasswordRequest('ben@example.com');
    const token = decodeURIComponent(/token=([^\s]+)/.exec(s.mailer.sent.at(-1)!.text!)![1]!);
    await c.auth.resetPassword({ resetToken: token, newPassword: 'bens new password' });
    const { user } = await c.auth.loginViaEmailPassword('ben@example.com', 'bens new password');
    expect(user.id).toBe('65a000000000000000000002');
    const mine = await c.entities.Task.list();
    expect(mine.map((t: any) => t.title)).toEqual(['Ben task']); // owner rule on created_by_id still works
    expect(await c.entities.Task.update('66b000000000000000000002', { status: 'open' })).toMatchObject({ status: 'open' });
  });

  it('importEntities() through the SDK creates records owned by the caller', async () => {
    const { client } = await s.user('importer@example.com');
    const file = new File(['title,priority\nFrom CSV,5\nSecond,1\n'], 'tasks.csv', { type: 'text/csv' });
    const r = await client.entities.Task.importEntities(file);
    expect(r.status).toBe('success');
    expect(r.output).toHaveLength(2);
    expect(await client.entities.Task.count({ title: 'From CSV', priority: 5 })).toBe(1);
  });
});
