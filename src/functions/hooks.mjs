// Module resolution hooks for running exported Base44 (Deno) functions on Node, unmodified:
//   npm:@base44/sdk@0.8.25 -> @base44/sdk, npm:stripe@14/sub -> stripe/sub, node:x stays node:x.
// Bare packages are looked up next to the function first, then from FUNCTIONS_NODE_MODULES_BASE
// (the server's own install), so `npm i stripe` in either place works.
let fallbackBase;

export async function initialize(data) {
  fallbackBase = data?.fallbackBase;
}

function stripNpm(spec) {
  const rest = spec.slice(4).replace(/^\/+/, '');
  const scoped = rest.startsWith('@');
  const parts = rest.split('/');
  const nameParts = scoped ? parts.slice(0, 2) : parts.slice(0, 1);
  const sub = parts.slice(nameParts.length);
  const last = nameParts.length - 1;
  nameParts[last] = nameParts[last].replace(/@[^@]*$/, (m) => (scoped && last === 0 ? m : ''));
  return [nameParts.join('/'), ...sub].join('/');
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('npm:')) {
    const bare = stripNpm(specifier);
    try {
      return await nextResolve(bare, context);
    } catch (e) {
      if (!fallbackBase) throw e;
      return nextResolve(bare, { ...context, parentURL: fallbackBase });
    }
  }
  if (specifier.startsWith('jsr:') || /^https?:\/\//.test(specifier)) {
    throw new Error(`base44-exit-server: "${specifier}" is a Deno-only import; replace it with an npm package to run this function on Node`);
  }
  return nextResolve(specifier, context);
}
