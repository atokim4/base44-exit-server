import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COVERAGE } from '../src/doctor/coverage.ts';
import { diagnose, formatText } from '../src/doctor/report.ts';
import { classify } from '../src/doctor/scan.ts';

const APP = join(import.meta.dirname, 'fixtures/doctor-app');

describe('base44-doctor scanner', () => {
  const r = diagnose(APP);
  const set = (area: string) => [...new Set(r.hits.filter((h) => h.area === area).map((h) => h.surface))].sort();

  it('follows aliases, destructuring, re-exports and optional chaining, and ignores look-alikes', () => {
    expect(set('frontend')).toEqual([
      'app.getPublicSettings',
      'auth.me',
      'entities.User',
      'entities.create',
      'entities.cursorPage',
      'entities.delete',
      'entities.dynamicName',
      'entities.filter',
      'entities.list',
      'entities.subscribe',
      'functions.invoke',
      'integrations.Core.InvokeLLM',
      'integrations.Core.UploadFile',
    ]);
    expect(set('functions')).toEqual(['asServiceRole', 'createClientFromRequest', 'entities.User', 'entities.list', 'integrations.Core.SendEmail']);
  });

  it('reports file:line for every call', () => {
    const me = r.hits.find((h) => h.surface === 'auth.me')!;
    expect(me).toMatchObject({ file: join('src', 'pages', 'Tasks.jsx'), line: 9 });
  });

  it('reads entities, rls, functions, Deno-only imports and workflows', () => {
    expect(r.facts).toMatchObject({
      entitySchemaDir: 'base44/entities',
      entityCount: 2,
      entitiesWithRls: 1,
      entitiesWithoutRls: ['Project'],
      functionCount: 1,
      denoOnlyImports: [{ fn: 'notify', spec: 'jsr:@std/datetime' }],
      workflowCount: 1,
      hostedAssetFiles: ['src/assets.js'],
    });
  });

  it('prints coverage with the work left', () => {
    const text = formatText(r);
    expect(text).toContain('MISSING  entities.subscribe');
    expect(text).toContain('notify: imports jsr:@std/datetime');
    expect(text.match(/notify: imports jsr:@std\/datetime/g)).toHaveLength(1); // two files, one line
    expect(text).toContain("1 file(s) load images/files from Base44's storage (src/assets.js)");
    expect(text).toMatch(/after 3 item\(s\) of work/);
    expect(text).toContain('16 SDK surfaces in 19 call sites: 13 covered, 2 partial, 1 missing');
  });

  it('every surface the classifier can emit has a coverage entry', () => {
    const emitted = new Set<string>();
    const paths = [
      ['entities', 'X', 'list'], ['entities', '*', 'get'], ['entities', 'User', 'update'], ['auth', 'me'], ['users', 'inviteUser'],
      ['integrations', 'Core', 'InvokeLLM'], ['integrations', 'Core', 'Nope'], ['integrations', 'custom', 'x'], ['integrations', 'Slack', 'send'],
      ['functions', 'invoke'], ['functions', 'fetch'], ['analytics', 'track'], ['app', 'getPublicSettings'], ['asServiceRole', 'agents', 'x'],
      ['payments', 'x'], ['sso', 'x'], ['mcp', 'x'], ['voice', 'x'], ['browser', 'x'], ['actors', 'x'], ['aiGateway', 'x'], ['appLogs', 'x'], ['connectors', 'x'],
    ];
    for (const p of paths) for (const s of classify(p, [])) emitted.add(s);
    for (const s of emitted) expect(COVERAGE[s], s).toBeDefined();
  });
});
