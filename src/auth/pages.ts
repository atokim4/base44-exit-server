/**
 * The pages Base44 hosts for an app and that exported code redirects to:
 *  - GET /login?from_url=…                     (auth.redirectToLogin, R4)
 *  - GET /api/apps/auth/logout?from_url=…       (auth.logout)
 * After login the browser goes to from_url?access_token=…; the exported app-params.js
 * reads access_token from the URL, stores it and strips it. from_url must be on an
 * allowed origin, otherwise the token would be handed to whoever wrote the link.
 */
import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import type { Config } from '../config.ts';

function parseAllowed(config: Config, raw: string | undefined): URL | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw, config.appUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // "*" in CORS_ORIGINS never widens redirects: a token must only go to origins named explicitly
  const origins = new Set([new URL(config.appUrl).origin, new URL(config.serverUrl).origin, ...config.corsOrigins.filter((o) => o !== '*')]);
  return origins.has(url.origin) ? url : null;
}

/** from_url if it is on an allowed origin, else the app's own URL. */
export function allowedRedirect(config: Config, raw: string | undefined): string {
  return (parseAllowed(config, raw) ?? new URL(config.appUrl)).toString();
}

/** The origin of raw if allowed, else null. */
export function allowedOrigin(config: Config, raw: string | undefined): string | null {
  return parseAllowed(config, raw)?.origin ?? null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function loginPage(config: Config, fromUrl: string, nonce: string, google: boolean): string {
  const appName = esc(config.appName);
  const api = `/api/apps/${encodeURIComponent(config.appId)}`;
  const googleHref = `/api/apps/auth/login?app_id=${encodeURIComponent(config.appId)}&from_url=${encodeURIComponent(fromUrl)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · ${appName}</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--fg:#16181d;--muted:#5b6270;--bg:#f6f5f2;--card:#fff;--line:#dcdad4;--accent:#1f5f4a}
@media (prefers-color-scheme:dark){:root{--fg:#ecebe8;--muted:#a3a7b0;--bg:#121314;--card:#1b1c1e;--line:#2e3033;--accent:#7cc3a6}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(380px,92vw);background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:1.3rem;margin:0 0 4px}p.sub{margin:0 0 20px;color:var(--muted);font-size:.93rem}
label{display:block;font-size:.85rem;margin:12px 0 4px;color:var(--muted)}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button,.g{display:block;width:100%;margin-top:18px;padding:11px;border-radius:8px;border:0;background:var(--accent);color:var(--card);font:inherit;font-weight:600;cursor:pointer;text-align:center;text-decoration:none}
.g{background:transparent;color:var(--fg);border:1px solid var(--line);margin-top:10px}
.switch{margin-top:16px;font-size:.9rem;color:var(--muted);text-align:center}.switch a{color:var(--accent)}
#err{min-height:1.4em;margin-top:12px;color:#c0392b;font-size:.9rem}
</style></head>
<body><main>
<h1 id="title">Sign in to ${appName}</h1><p class="sub" id="subtitle">Use your email and password.</p>
<form id="f" novalidate>
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
<div id="otpbox" hidden><label for="otp">Code from your email</label><input id="otp" name="otp" inputmode="numeric" autocomplete="one-time-code"></div>
<button id="submit" type="submit">Sign in</button>
</form>
${google ? `<a class="g" href="${esc(googleHref)}">Continue with Google</a>` : ''}
<div id="err" role="alert"></div>
<div class="switch"><span id="swtext">No account yet?</span> <a href="#" id="sw">Create one</a></div>
</main>
<script nonce="${nonce}">
const api=${JSON.stringify(api)}, fromUrl=${JSON.stringify(fromUrl)};
let mode='login';const $=(id)=>document.getElementById(id);
function go(token){const u=new URL(fromUrl);u.searchParams.set('access_token',token);location.href=u.toString();}
$('sw').onclick=(e)=>{e.preventDefault();mode=mode==='login'?'register':'login';
$('title').textContent=(mode==='login'?'Sign in to ':'Create an account for ')+${JSON.stringify(config.appName)};
$('submit').textContent=mode==='login'?'Sign in':'Create account';$('swtext').textContent=mode==='login'?'No account yet?':'Already registered?';
$('sw').textContent=mode==='login'?'Create one':'Sign in';$('password').autocomplete=mode==='login'?'current-password':'new-password';$('err').textContent='';};
async function post(path,body){const r=await fetch(api+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.message||('Request failed ('+r.status+')'));return j;}
$('f').onsubmit=async(e)=>{e.preventDefault();$('err').textContent='';$('submit').disabled=true;
const email=$('email').value.trim(),password=$('password').value;
try{
 if(mode==='verify'){const j=await post('/auth/verify-otp',{email,otp_code:$('otp').value.trim()});return go(j.access_token);}
 if(mode==='register'){const j=await post('/auth/register',{email,password});
  if(j.access_token)return go(j.access_token);
  mode='verify';$('otpbox').hidden=false;$('submit').textContent='Verify';$('subtitle').textContent='We sent a 6-digit code to '+email+'.';return;}
 const j=await post('/auth/login',{email,password});go(j.access_token);
}catch(x){$('err').textContent=x.message;}finally{$('submit').disabled=false;}};
</script></body></html>`;
}

export function mountPages(app: Hono<any>, config: Config, googleEnabled: () => boolean): void {
  app.get('/login', (c) => {
    const nonce = randomBytes(16).toString('base64');
    const from = allowedRedirect(config, c.req.query('from_url'));
    c.header('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
    return c.html(loginPage(config, from, nonce, googleEnabled()));
  });
  app.get('/api/apps/auth/logout', (c) => c.redirect(allowedRedirect(config, c.req.query('from_url')), 302));
}
