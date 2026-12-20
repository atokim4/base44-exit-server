/**
 * base44-doctor scanner: finds which @base44/sdk surfaces a repository calls, by parsing
 * JS/TS/JSX (oxc-parser) and following the client through aliases and re-exports
 * (`export const Task = base44.entities.Task`, `const { InvokeLLM } = base44.integrations.Core`,
 * imports of those names in other files).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseSync } from 'oxc-parser';
import { parseJsonc } from '../entities/schema.ts';

export type Area = 'frontend' | 'functions';

export interface Hit {
  surface: string;
  file: string;
  line: number;
  area: Area;
}

type Node = { type: string; start: number; end: number; [k: string]: unknown };
type Path = string[]; // property names from the client; '*' = computed at runtime

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'coverage', '.next', 'out', '.vercel', '.netlify', '.output', '.turbo', 'vendor']);
const EXT = /\.(m?[jt]sx?|cjs)$/;
// Uploads and generated images on Base44 are served from these hosts; they stay there after an export.
const BASE44_ASSET = /https:\/\/(?:media\.base44\.com\/|[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\/base44-prod\/)/;
const MAX_FILE = 1_000_000;

const ENTITY_METHODS = new Set(['list', 'filter', 'get', 'create', 'update', 'delete', 'deleteMany', 'bulkCreate', 'bulkUpdate', 'updateMany', 'count', 'aggregate', 'upsert', 'importEntities', 'subscribe']);
const AUTH_METHODS = new Set(['me', 'updateMe', 'loginViaEmailPassword', 'register', 'verifyOtp', 'resendOtp', 'logout', 'redirectToLogin', 'loginWithProvider', 'isAuthenticated', 'setToken', 'resetPasswordRequest', 'resetPassword', 'changePassword', 'inviteUser']);
const CORE = new Set(['InvokeLLM', 'UploadFile', 'SendEmail', 'GenerateImage', 'ExtractDataFromUploadedFile', 'UploadPrivateFile', 'CreateFileSignedUrl']);
const MODULES = new Set(['payments', 'sso', 'mcp', 'voice', 'browser', 'actors', 'aiGateway', 'agents', 'appLogs', 'connectors']);
const CLIENT_FACTORIES = new Set(['createClient', 'createClientFromRequest']);
const ROOT_NAMES = new Set(['base44', 'base44Client']);

export function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries.sort()) {
      if (SKIP_DIRS.has(e) || e.startsWith('.')) continue;
      const p = join(dir, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (EXT.test(e) && !e.endsWith('.d.ts') && st.size <= MAX_FILE) out.push(p);
    }
  };
  walk(root);
  return out;
}

export function areaOf(rel: string): Area {
  const parts = rel.split(sep);
  return parts.includes('functions') ? 'functions' : 'frontend';
}

function unwrap(n: Node | null | undefined): Node | null {
  while (n && (n.type === 'ChainExpression' || n.type === 'TSNonNullExpression' || n.type === 'TSAsExpression' || n.type === 'ParenthesizedExpression' || n.type === 'TSSatisfiesExpression' || n.type === 'AwaitExpression')) {
    n = (n.expression ?? n.argument) as Node;
  }
  return n ?? null;
}

function propName(m: Node): string | null {
  const p = m.property as Node;
  if (!m.computed) return p.type === 'Identifier' || p.type === 'PrivateIdentifier' ? String(p.name) : null;
  if (p.type === 'Literal' && typeof p.value === 'string') return p.value;
  if (p.type === 'TemplateLiteral' && (p.expressions as Node[]).length === 0) return String(((p.quasis as Node[])[0]!.value as { cooked: string }).cooked);
  return '*';
}

function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const k in n) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = n[k];
    if (Array.isArray(v)) for (const x of v) if (x && typeof x === 'object' && typeof (x as Node).type === 'string') out.push(x as Node);
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Node).type === 'string') out.push(v as Node);
  }
  return out;
}

function walk(n: Node, fn: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  fn(n, parent);
  for (const c of children(n)) walk(c, fn, n);
}

interface ParsedFile {
  rel: string;
  area: Area;
  program: Node;
  lineStarts: number[];
  source: string;
}

function lineOf(f: ParsedFile, offset: number): number {
  let lo = 0;
  let hi = f.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (f.lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Maps SDK call paths to census surface ids. */
export function classify(path: Path, args: Node[]): string[] {
  const out: string[] = [];
  let p = path;
  if (p[0] === 'asServiceRole') {
    out.push('asServiceRole');
    p = p.slice(1);
  }
  const [m, a, b] = p;
  if (m === 'entities' && a !== undefined && b !== undefined) {
    if (a === '*') out.push('entities.dynamicName');
    if (a === 'User') out.push('entities.User');
    if (ENTITY_METHODS.has(b)) {
      out.push(`entities.${b}`);
      const opt = b === 'list' ? args[0] : b === 'filter' ? args[1] : undefined;
      if (opt && unwrap(opt)?.type === 'ObjectExpression') out.push('entities.cursorPage');
    }
  } else if (m === 'auth' && a && AUTH_METHODS.has(a)) out.push(`auth.${a}`);
  else if (m === 'users' && a === 'inviteUser') out.push('users.inviteUser');
  else if (m === 'integrations' && a !== undefined && b !== undefined) {
    if (a === 'Core') out.push(CORE.has(b) ? `integrations.Core.${b}` : 'integrations.Core.other');
    else if (a === 'custom') out.push('integrations.custom');
    else out.push('integrations.installable');
  } else if (m === 'functions' && (a === 'invoke' || a === 'fetch')) out.push(`functions.${a}`);
  else if (m === 'analytics' && a === 'track') out.push('analytics.track');
  else if (m === 'app' && a === 'getPublicSettings') out.push('app.getPublicSettings');
  else if (m && MODULES.has(m) && a !== undefined) out.push(m);
  return out;
}

export function scanRepo(root: string): Hit[] {
  const files: ParsedFile[] = [];
  for (const abs of listSourceFiles(root)) {
    const source = readFileSync(abs, 'utf8');
    if (!/base44|createClient|entities|integrations/.test(source)) continue;
    const rel = relative(root, abs);
    let program: Node;
    try {
      const r = parseSync(abs, source, { sourceType: 'unambiguous' } as never);
      program = r.program as unknown as Node;
    } catch {
      continue;
    }
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
    files.push({ rel, area: areaOf(rel), program, lineStarts, source });
  }

  // exported aliases visible to other files by name: export const Task = base44.entities.Task
  const exported = new Map<string, Path>();
  const locals = new Map<ParsedFile, Map<string, Path>>();

  // local names bound to @base44/sdk's createClient / createClientFromRequest, per file
  const factories = new Map<ParsedFile, Set<string>>();
  for (const f of files) {
    const set = new Set<string>();
    for (const n of (f.program.body as Node[]) ?? []) {
      if (n.type !== 'ImportDeclaration' || !/@base44\/sdk/.test(String((n.source as Node).value))) continue;
      for (const sp of (n.specifiers as Node[]) ?? []) {
        if (sp.type !== 'ImportSpecifier') continue;
        const imported = String((sp.imported as Node).name ?? (sp.imported as Node).value);
        if (CLIENT_FACTORIES.has(imported)) set.add(String((sp.local as Node).name));
      }
    }
    factories.set(f, set);
  }
  const fromRequest = new Map<ParsedFile, Set<string>>();
  const fromRequestNames = (f: ParsedFile): Set<string> => {
    let set = fromRequest.get(f);
    if (!set) {
      set = new Set();
      for (const n of (f.program.body as Node[]) ?? []) {
        if (n.type !== 'ImportDeclaration' || !/@base44\/sdk/.test(String((n.source as Node).value))) continue;
        for (const sp of (n.specifiers as Node[]) ?? []) {
          if (sp.type === 'ImportSpecifier' && String((sp.imported as Node).name ?? (sp.imported as Node).value) === 'createClientFromRequest') set.add(String((sp.local as Node).name));
        }
      }
      fromRequest.set(f, set);
    }
    return set;
  };
  const isFactoryCall = (n: Node | null, f: ParsedFile, name?: string): boolean => {
    if (n?.type !== 'CallExpression') return false;
    const callee = unwrap(n.callee as Node);
    return callee?.type === 'Identifier' && factories.get(f)!.has(String(callee.name)) && (name === undefined || callee.name === name);
  };

  const resolve = (n: Node | null, scope: Map<string, Path>, f: ParsedFile): Path | null => {
    n = unwrap(n);
    if (!n) return null;
    if (n.type === 'Identifier') return scope.get(String(n.name)) ?? null;
    if (n.type === 'MemberExpression') {
      const base = resolve(n.object as Node, scope, f);
      const name = propName(n);
      return base && name ? [...base, name] : null;
    }
    if (isFactoryCall(n, f)) return [];
    return null;
  };

  // a few rounds so aliases of aliases across files settle
  for (let round = 0; round < 3; round++) {
    for (const f of files) {
      const scope = locals.get(f) ?? new Map<string, Path>();
      locals.set(f, scope);
      for (const n of ROOT_NAMES) if (!scope.has(n) && new RegExp(`\\b${n}\\b`).test(f.source)) scope.set(n, []);
      walk(f.program, (n) => {
        if (n.type === 'ImportDeclaration') {
          for (const s of (n.specifiers as Node[]) ?? []) {
            if (s.type !== 'ImportSpecifier') continue;
            const imported = String((s.imported as Node).name ?? (s.imported as Node).value);
            const local = String((s.local as Node).name);
            const p = exported.get(imported);
            if (p && !scope.has(local)) scope.set(local, p);
          }
        }
        if (n.type === 'VariableDeclarator' && n.init) {
          const p = resolve(n.init as Node, scope, f);
          if (!p) return;
          const id = n.id as Node;
          if (id.type === 'Identifier') scope.set(String(id.name), p);
          else if (id.type === 'ObjectPattern') {
            for (const prop of id.properties as Node[]) {
              if (prop.type !== 'Property') continue;
              const key = prop.computed ? '*' : String((prop.key as Node).name ?? (prop.key as Node).value);
              const val = unwrap(prop.value as Node);
              const target = val?.type === 'AssignmentPattern' ? (val.left as Node) : val;
              if (target?.type === 'Identifier') scope.set(String(target.name), [...p, key]);
            }
          }
        }
        if (n.type === 'ExportNamedDeclaration') {
          const d = n.declaration as Node | null;
          if (d?.type === 'VariableDeclaration') {
            for (const decl of d.declarations as Node[]) {
              const id = decl.id as Node;
              const names: string[] = id.type === 'Identifier' ? [String(id.name)] : id.type === 'ObjectPattern' ? (id.properties as Node[]).map((pp) => String(((unwrap(pp.value as Node) ?? {}) as Node).name)) : [];
              for (const nm of names) {
                const p = scope.get(nm);
                if (p) exported.set(nm, p);
              }
            }
          }
          for (const s of (n.specifiers as Node[]) ?? []) {
            const local = String((s.local as Node).name);
            const ex = String((s.exported as Node).name ?? (s.exported as Node).value);
            const p = scope.get(local);
            if (p) exported.set(ex, p);
          }
        }
      });
    }
  }

  const hits: Hit[] = [];
  const seen = new Set<string>();
  const add = (f: ParsedFile, surface: string, offset: number) => {
    const line = lineOf(f, offset);
    const key = `${surface}|${f.rel}|${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ surface, file: f.rel, line, area: f.area });
  };
  for (const f of files) {
    const scope = locals.get(f)!;
    walk(f.program, (n) => {
      if (n.type === 'CallExpression') {
        const callee = unwrap(n.callee as Node);
        if (callee?.type === 'Identifier' && factories.get(f)!.has(String(callee.name)) && fromRequestNames(f).has(String(callee.name))) {
          add(f, 'createClientFromRequest', n.start);
        }
        const p = resolve(callee, scope, f);
        if (p && p.length) for (const s of classify(p, n.arguments as Node[])) add(f, s, n.start);
      } else if (n.type === 'MemberExpression' && propName(n) === 'asServiceRole' && resolve(n.object as Node, scope, f)) {
        add(f, 'asServiceRole', n.start);
      } else if ((n.type === 'Literal' && typeof n.value === 'string' && n.value.includes('/public-settings/by-id')) || (n.type === 'TemplateElement' && String((n.value as { raw: string }).raw).includes('/public-settings/by-id'))) {
        add(f, 'app.getPublicSettings', n.start);
      }
    });
  }
  return hits.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line || x.surface.localeCompare(y.surface));
}

export interface RepoFacts {
  entitySchemaDir: string | null;
  entityCount: number;
  entitiesWithRls: number;
  entitiesWithoutRls: string[];
  functionDirs: string[];
  functionCount: number;
  denoOnlyImports: { fn: string; spec: string }[];
  workflowCount: number;
  /** Source files that load images or files straight from Base44's storage. */
  hostedAssetFiles: string[];
}

export function repoFacts(root: string): RepoFacts {
  // Some exports keep schemas in more than one place; read the folder that holds the most of them.
  let entityDir: string | null = null;
  let best: string[] = [];
  for (const d of ['base44/entities', 'entities', 'src/entities']) {
    if (!existsSync(join(root, d)) || !statSync(join(root, d)).isDirectory()) continue;
    const files = readdirSync(join(root, d)).filter((f) => /\.jsonc?$/.test(f));
    if (files.length > best.length) [entityDir, best] = [d, files];
  }
  let entityCount = 0;
  let withRls = 0;
  const without: string[] = [];
  if (entityDir) {
    for (const f of best) {
      let schema: Record<string, unknown>;
      try {
        schema = parseJsonc(readFileSync(join(root, entityDir, f), 'utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!schema || typeof schema !== 'object' || !('properties' in schema || 'type' in schema)) continue;
      entityCount++;
      const name = f.replace(/\.jsonc?$/, '');
      const rls = schema.rls;
      if (rls && typeof rls === 'object' && Object.keys(rls).length > 0) withRls++;
      else if (name !== 'User') without.push(name); // the built-in User entity has platform rules
    }
  }
  const fnDirs = ['base44/functions', 'functions'].filter((d) => existsSync(join(root, d)) && statSync(join(root, d)).isDirectory());
  let functionCount = 0;
  const deno: { fn: string; spec: string }[] = [];
  for (const d of fnDirs) {
    for (const item of readdirSync(join(root, d))) {
      const p = join(root, d, item);
      const files = statSync(p).isDirectory() ? listSourceFiles(p) : EXT.test(item) ? [p] : [];
      if (!files.length) continue;
      functionCount++;
      for (const file of files) {
        const src = readFileSync(file, 'utf8');
        for (const m of src.matchAll(/from\s+['"]((?:jsr:|https?:\/\/)[^'"]+)['"]/g)) {
          const fn = item.replace(EXT, '');
          if (!deno.some((x) => x.fn === fn && x.spec === m[1])) deno.push({ fn, spec: m[1]! });
        }
      }
    }
  }
  const wf = join(root, 'base44/workflows');
  const workflowCount = existsSync(wf) ? readdirSync(wf).filter((f) => /\.jsonc?$/.test(f)).length : 0;
  const hostedAssetFiles: string[] = [];
  for (const file of [...listSourceFiles(root), join(root, 'index.html')]) {
    if (!existsSync(file)) continue;
    if (BASE44_ASSET.test(readFileSync(file, 'utf8'))) hostedAssetFiles.push(relative(root, file));
  }
  return { entitySchemaDir: entityDir, entityCount, entitiesWithRls: withRls, entitiesWithoutRls: without, functionDirs: fnDirs, functionCount, denoOnlyImports: deno, workflowCount, hostedAssetFiles };
}
