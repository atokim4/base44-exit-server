// Generates resources/sdk-schemas.json from the SDK's .d.ts (via scripts/sdk-types.ts).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGenerator } from 'ts-json-schema-generator';

const root = join(import.meta.dirname, '..');
const gen = createGenerator({
  path: join(root, 'scripts/sdk-types.ts'),
  tsconfig: join(root, 'tsconfig.json'),
  type: '*',
  expose: 'export',
  additionalProperties: false,
  skipTypeCheck: true,
});
const schema = gen.createSchema('*');
const version = JSON.parse((await import('node:fs')).readFileSync(join(root, 'node_modules/@base44/sdk/package.json'), 'utf8')).version;
writeFileSync(join(root, 'resources/sdk-schemas.json'), JSON.stringify({ sdkVersion: version, ...schema }, null, 1) + '\n');
console.log(`sdk ${version}: ${Object.keys(schema.definitions ?? {}).length} definitions`);
