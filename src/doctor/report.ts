import { coverageOf, type Coverage } from './coverage.ts';
import { repoFacts, scanRepo, type Hit, type RepoFacts } from './scan.ts';

export interface SurfaceSummary {
  surface: string;
  coverage: Coverage;
  note: string;
  calls: number;
  areas: string[];
  examples: string[];
}

export interface DoctorReport {
  root: string;
  surfaces: SurfaceSummary[];
  facts: RepoFacts;
  totals: { calls: number; covered: number; partial: number; missing: number };
  verdict: string;
  hits: Hit[];
}

export function diagnose(root: string): DoctorReport {
  const hits = scanRepo(root);
  const facts = repoFacts(root);
  const by = new Map<string, Hit[]>();
  for (const h of hits) by.set(h.surface, [...(by.get(h.surface) ?? []), h]);
  const order: Record<Coverage, number> = { no: 0, partial: 1, yes: 2 };
  const surfaces = [...by.entries()]
    .map(([surface, hs]) => {
      const c = coverageOf(surface);
      return {
        surface,
        coverage: c.coverage,
        note: c.note,
        calls: hs.length,
        areas: [...new Set(hs.map((h) => h.area))].sort(),
        examples: hs.slice(0, 3).map((h) => `${h.file}:${h.line}`),
      };
    })
    .sort((a, b) => order[a.coverage] - order[b.coverage] || b.calls - a.calls || a.surface.localeCompare(b.surface));
  const sum = (c: Coverage) => surfaces.filter((s) => s.coverage === c).reduce((n, s) => n + s.calls, 0);
  const totals = { calls: hits.length, covered: sum('yes'), partial: sum('partial'), missing: sum('no') };
  const blockers = surfaces.filter((s) => s.coverage === 'no').length + (facts.denoOnlyImports.length ? 1 : 0) + (facts.workflowCount ? 1 : 0);
  const verdict =
    hits.length === 0
      ? 'No @base44/sdk calls found.'
      : blockers === 0
        ? `Runs on base44-exit-server by pointing the app at it${totals.partial ? '; check the partial items above' : ''}.`
        : `Runs on base44-exit-server after ${blockers} item(s) of work (the MISSING lines).`;
  return { root, surfaces, facts, totals, verdict, hits };
}

const ICON: Record<Coverage, string> = { yes: 'ok     ', partial: 'partial', no: 'MISSING' };

export function formatText(r: DoctorReport): string {
  const L: string[] = [];
  L.push(`base44-doctor: ${r.root}`);
  L.push('');
  const n = (c: Coverage) => r.surfaces.filter((s) => s.coverage === c).length;
  L.push(`${r.surfaces.length} SDK surfaces in ${r.totals.calls} call sites: ${n('yes')} covered, ${n('partial')} partial, ${n('no')} missing`);
  L.push('');
  for (const s of r.surfaces) {
    L.push(`  ${ICON[s.coverage]}  ${s.surface.padEnd(42)} ${String(s.calls).padStart(4)}  ${s.areas.join('+')}`);
    if (s.coverage !== 'yes' && s.note) L.push(`           ${s.note}`);
    if (s.coverage === 'no') L.push(`           e.g. ${s.examples.join(', ')}`);
  }
  const f = r.facts;
  L.push('');
  L.push(`Entities: ${f.entityCount}${f.entitySchemaDir ? ` in ${f.entitySchemaDir}` : ''}, ${f.entitiesWithRls} with rls rules`);
  if (f.entitiesWithoutRls.length) {
    L.push(`  Without rls, every record is readable and writable by every user (and by visitors on a public app),`);
    L.push(`  on Base44 and here alike: ${f.entitiesWithoutRls.slice(0, 12).join(', ')}${f.entitiesWithoutRls.length > 12 ? ', …' : ''}`);
  }
  L.push(`Backend functions: ${f.functionCount}${f.functionDirs.length ? ` in ${f.functionDirs.join(', ')}` : ''}`);
  for (const d of f.denoOnlyImports.slice(0, 10)) L.push(`  MISSING  ${d.fn}: imports ${d.spec} (Deno-only; swap for an npm package)`);
  if (f.workflowCount) L.push(`  MISSING  ${f.workflowCount} workflow(s) in base44/workflows: re-create as cron jobs or functions`);
  if (f.hostedAssetFiles.length) {
    L.push(`Assets: ${f.hostedAssetFiles.length} file(s) load images/files from Base44's storage (${f.hostedAssetFiles.slice(0, 3).join(', ')}${f.hostedAssetFiles.length > 3 ? ', …' : ''}).`);
    L.push(`  Copy them into public/ or your bucket before the old app is deleted.`);
  }
  L.push('');
  L.push(r.verdict);
  return L.join('\n');
}
