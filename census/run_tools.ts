// Runs the frozen base44-doctor and the grep baseline over a sample; writes <split>-predictions.json.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diagnose } from '../src/doctor/report.ts';

const split = process.argv[2] ?? 'heldout';
const base = join(import.meta.dirname, '..');
const sample = JSON.parse(readFileSync(join(import.meta.dirname, `${split}-sample.json`), 'utf8')) as { repo: string; dir: string }[];
const out: Record<string, unknown> = {};
for (const s of sample) {
  const dir = join(base, s.dir);
  const r = diagnose(dir);
  const by = (a: string) => [...new Set(r.hits.filter((h) => h.area === a).map((h) => h.surface))].sort();
  const grep = JSON.parse(execFileSync('python3', [join(import.meta.dirname, 'grep_baseline.py'), dir], { encoding: 'utf8' }));
  out[s.repo] = {
    doctor: { surfaces_frontend: by('frontend'), surfaces_functions: by('functions'), entity_count: r.facts.entityCount, entities_with_rls: r.facts.entitiesWithRls, backend_function_count: r.facts.functionCount, calls: r.totals.calls },
    grep,
  };
}
writeFileSync(join(import.meta.dirname, `${split}-predictions.json`), JSON.stringify(out, null, 1));
console.log(`${Object.keys(out).length} repos -> ${split}-predictions.json`);
