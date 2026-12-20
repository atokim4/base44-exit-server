/** base44-doctor <exported-app-folder> [--json] */
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { diagnose, formatText } from './report.ts';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--')) ?? '.';
if (!existsSync(dir) || !statSync(dir).isDirectory()) {
  console.error(`base44-doctor: ${dir} is not a folder\nusage: base44-doctor <exported-app-folder> [--json]`);
  process.exit(2);
}
const report = diagnose(resolve(dir));
if (args.includes('--json')) {
  const { hits, ...rest } = report;
  console.log(JSON.stringify(args.includes('--hits') ? report : { ...rest, hits: hits.length }, null, 2));
} else {
  console.log(formatText({ ...report, root: dir }));
}
