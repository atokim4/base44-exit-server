# base44-exit-server

A self-hosted backend for apps exported from Base44. It runs on Node, Hono and Postgres.

An exported Base44 app is a Vite + React frontend that still talks to Base44's API through `@base44/sdk`. Its
`base44Client.js` calls `createClient({ serverUrl: '' , appBaseUrl, ... })`, so every call goes to `/api/apps/<id>/...`
on the same origin. Data exporters move the rows but leave the code calling Base44's backend.

This server answers those same calls. The exported frontend and its `base44/functions` run **unmodified**. You
point them at this server instead of base44.app, and the data lives in your own Postgres.

> Not affiliated with, endorsed by or connected to Base44. "Base44" is used only to say what this is compatible
> with. Everything here was built from the MIT-licensed `@base44/sdk` 0.8.67 package, the public docs and public
> MIT repositories. Base44's live API was never called.

## What is measured

| claim | how it is checked |
|---|---|
| The unmodified SDK works against this server | `test/parity.test.ts` drives `@base44/sdk` 0.8.67 from npm. Every response is validated with ajv against JSON schemas generated from the SDK's own `.d.ts` types. **24 of 24 supported surfaces pass.** 6 unsupported surfaces fail loudly (501), never silently. |
| Filters mean what they mean on Base44 (Mongo semantics) | `test/filter.test.ts`: hand cases, plus **400 random filters per run** compared with mingo as the reference. A deliberately broken `$ne` was caught on the 41st random case. |
| Row rules hold | anonymous writes, cross-user writes and forged `created_by_id` are **rejected** (`test/sdk-entities.test.ts`). Field-level rules hide and protect fields. |
| A real exported app runs | an MIT Base44 export, built with **0 source edits**, passes a Chrome e2e of **7 of 7 steps with 0 API errors** (see Proof). |
| base44-doctor finds the SDK calls | frozen before labelling. On 80 held-out public repos it scored **precision 0.982 / recall 0.980**, against 0.936 / 0.978 for a naive grep (see Census). |

`npm test` runs 75 tests against a real Postgres 18 (embedded-postgres), a real SMTP server and stub OpenAI and
Google endpoints.

## Quick start

Requirements: Node 22.18+ and Postgres (tested on 18).

```bash
git clone https://github.com/atokim4/base44-exit-server && cd base44-exit-server
npm ci
cp .env.example .env    # set APP_ID, DATABASE_URL, JWT_SECRET, ENTITIES_DIR (all settings are documented there)
npm run doctor -- ../my-export          # what your app uses, and what is missing
npm start                                # tables are created on first start
```

**Development.** The export's own `@base44/vite-plugin` proxies `/api` to `VITE_BASE44_APP_BASE_URL`. Set that one
variable and run the app as usual:

```bash
cd ../my-export
VITE_BASE44_APP_ID=my-app VITE_BASE44_APP_BASE_URL=http://localhost:8787 npm run dev
```

This was checked end to end through the Vite proxy: register, login, `create`, `list` and `me()`.

**Production.** Run `vite build` and set `STATIC_DIR=../my-export/dist`. The server then serves the built frontend
and the API on one origin, the way the export expects. Put it behind any TLS proxy (Caddy, nginx, a PaaS).

### Moving the data

```bash
npm run import -- ./csv-folder               # one CSV per entity, file name = entity name (User.csv first)
npm run import -- ./Task.csv --entity Task --dry-run
```

Values are typed by the entity schema, and record ids are kept so references between entities still work. The
SDK's `entities.X.importEntities(file)` works too.

## What is supported

Supported surfaces, each tested through the unmodified SDK and schema-checked (`resources/parity.json`):

| area | surfaces |
|---|---|
| entities | create, bulkCreate, get, list, filter (all operators), cursor pages, distinct, update, bulkUpdate, updateMany (`$set/$inc/$push/...`), upsert, aggregate (groupBy, date buckets, sum/avg/min/max/count_distinct, having), count, importEntities, delete, deleteMany |
| auth | me, updateMe, loginViaEmailPassword, register, verifyOtp, resendOtp, resetPasswordRequest, resetPassword, changePassword, setToken, logout, redirectToLogin (hosted `/login` page), loginWithProvider('google') with PKCE + nonce, users.inviteUser |
| app | public-settings (`private_with_login` / `public_with_login` / `public_without_login`), appLogs and analytics (accepted and stored) |
| integrations.Core | UploadFile, UploadPrivateFile, CreateFileSignedUrl (disk or any S3-compatible bucket), InvokeLLM (any OpenAI-compatible endpoint, with `response_json_schema`), GenerateImage, SendEmail (SMTP) |
| functions | `base44/functions/<name>/entry.ts` written for `Deno.serve` runs on Node unmodified. `npm:` imports are resolved, `createClientFromRequest`, `auth.me()` and `asServiceRole` work. |

**Not supported** (they answer 501 and name the surface): realtime `entities.subscribe`, agents, connectors,
`ExtractDataFromUploadedFile` and other Core endpoints, installable integrations (Slack etc.), payments, mcp,
aiGateway, voice, and `base44/workflows`. Functions that import `jsr:` or `https:` modules need those imports swapped
for npm packages. The doctor lists each one.

Partial: Google is the only social login. InvokeLLM ignores `add_context_from_internet` and uses one model.
SendEmail only writes to users of the app unless `EMAIL_ANY_RECIPIENT=true`, so the server is not an open relay.

## Security model

Base44's documented rules are enforced in SQL and per record:
- `rls` keys: create/read/update/delete plus legacy `write`;
- `{{user.*}}` templates, `user_condition`, `data.` paths and `$or/$and/$nor`;
- field-level rules.

Denied list → empty list. Denied get → 404. Denied write → 403. Filtering or sorting on a field you cannot read → 403.

The default is Base44's own: **an entity with no `rls` block is open to every user of the app.** The doctor warns
about each such entity. In the census, 71 of 78 exported apps had at least one.

Other details:
- Passwords use scrypt; tokens are HS256 JWTs with a version that a password reset revokes.
- Login, OTP and reset are throttled per email.
- Redirects after login only go to your own origins.
- Uploaded HTML is served as an attachment inside a sandbox CSP.
- The service token is compared in constant time.
- With `ENTITIES_DIR` set, entities without a schema answer 404.

## base44-doctor

```bash
npm run doctor -- ./my-export          # text report
npm run doctor -- ./my-export --json   # machine-readable, add --hits for every call site
```

It parses every source file with oxc and follows aliases, destructuring and re-exports. It only counts clients
created by `@base44/sdk`, so a Supabase `createClient` is ignored. It also reads the entity schemas, functions and
workflows. Output for the test fixture:

```
16 SDK surfaces in 19 call sites: 13 covered, 2 partial, 1 missing

  MISSING  entities.subscribe                            1  frontend
           realtime updates are not implemented: poll with list()/filter() or add a websocket
           e.g. src/pages/Tasks.jsx:18
  partial  integrations.Core.InvokeLLM                   1  frontend
           any OpenAI-compatible endpoint; add_context_from_internet is ignored, one model for all
  ...
Entities: 2 in base44/entities, 1 with rls rules
  Without rls, every record is readable and writable by every user (and by visitors on a public app),
  on Base44 and here alike: Project
Backend functions: 1 in base44/functions
  MISSING  notify: imports jsr:@std/datetime (Deno-only; swap for an npm package)
  MISSING  1 workflow(s) in base44/workflows: re-create as cron jobs or functions
Assets: 1 file(s) load images/files from Base44's storage (src/assets.js).
  Copy them into public/ or your bucket before the old app is deleted.

Runs on base44-exit-server after 3 item(s) of work (the MISSING lines).
```

## Census: what public Base44 apps actually use

`census/` has the scripts and data. The steps:
1. GitHub repo search for "base44", in 28 monthly shards from 2024-09 to 2026-12. No shard hit the 1,000-result cap.
2. That gave 6,764 candidates. 3,938 of them have `@base44/sdk` in their root package.json, almost all on 0.8.x.
3. A seeded split (seed 20261220) drew 80 held-out repos and 40 dev repos.
4. The doctor was built on the dev repos only and frozen at commit `105dba0`, with its held-out predictions hashed
   (`DOCTOR-FROZEN.txt`).
5. Then a separate labeller read the 80 held-out repos by hand from `LABEL-BRIEF.txt`, without seeing this
   project, and froze the labels (`FROZEN.txt`).
6. `score.py` was written before any label existed. It ran once.

Numbers below are from the **held-out labels only**. There are 78 exported apps, plus 2 broken exports with every
file flattened into the root. Intervals are Wilson 95%.

| | apps | share |
|---|---|---|
| `auth.me` | 76 | 97% |
| `entities.create` / `list` / `filter` | 66 / 64 / 55 | 85% / 82% / 71% |
| backend functions | 52 | 67% |
| `asServiceRole` in functions | 47 | 60% |
| `Core.InvokeLLM` | 38 | 49% (38-60%) |
| `Core.UploadFile` | 37 | 47% |
| `Core.SendEmail` | 28 | 36% |
| realtime `subscribe` | 15 | 19% (12-29%) |
| connectors / agents | 9 / 8 | 12% / 10% |
| at least one entity with no `rls` block | 71 | 91% |

Entity schemas: 1,263, of which 329 (26%) have rules.

**Fit:**
- 7 of 78 apps use only fully supported surfaces.
- 47 of 78 (60%, CI 49-70%) need no new server code once the partial ones are counted.
- The other 31 are blocked mainly by subscribe (15), connectors (9), agents (8) and ExtractData (7).

**Doctor vs grep** on (area, surface) pairs:

| | precision | recall | false positives |
|---|---|---|---|
| base44-doctor v0.1 (frozen) | 0.982 | 0.980 | 29 |
| naive regex | 0.936 | 0.978 | 109 |

Most grep false positives (43) come from a local variable named `isAuthenticated` in the exported AuthContext.

The doctor that was scored is kept byte for byte in `census/frozen-doctor/`. Run
`cd census/frozen-doctor && sha256sum *.txt` and compare with `DOCTOR-FROZEN.txt`. All hashes match. Changes made
after scoring are not part of these numbers: one line per Deno import, the assets check and the header counts.

Caveats:
- Only public repos that mention "base44" are in the frame. Private apps are not.
- n = 80, so the intervals are wide.
- A surface counts if the code calls it anywhere.

## Proof: a real export, before and after

`npm run e2e` uses [Martin-Christian/typenquiz](https://github.com/Martin-Christian/typenquiz) (MIT), a German
personality-quiz builder exported from Base44. It is pinned to commit `d0f0ffe`. The script builds it with
`vite build` and **no source edits**, then drives Chrome:

| step | result |
|---|---|
| BEFORE: the build with no Base44 backend | empty shell; 5 `/api` calls fail |
| AFTER: same build served by this server | redirects to the hosted `/login` |
| register | first user is admin, back in the app with a token |
| create a quiz in the builder, reload | listed on the dashboard |
| Postgres row | has Base44 server fields and `created_by` |
| logout | goes through the server back to `/login` |
| the app's backend function | loads unmodified |

The result is **7 of 7 steps with 0 API errors**. Details are in `e2e/results/typenquiz.json`.

| before | after: login | after: quiz saved |
|---|---|---|
| ![before](e2e/results/before.png) | ![login](e2e/results/after-1-login.png) | ![quiz](e2e/results/after-3-dashboard-quiz.png) |

The logo in those screenshots still loads from Base44's storage. That is exactly what the doctor's assets check is for.

## Development

```bash
npm test            # 75 tests, real Postgres via embedded-postgres
npm run typecheck   # tsc 7, strict
npm run e2e         # needs Chrome at /usr/bin/google-chrome (or CHROME_PATH)
```

Layout:
- `src/query`: the filter → SQL compiler;
- `src/entities`: store, rules, aggregates;
- `src/auth`;
- `src/integrations`;
- `src/functions`: the Deno shim and loader;
- `src/import`: CSV import;
- `src/doctor`;
- `scripts/gen-sdk-schemas.ts`: SDK `.d.ts` → JSON schemas;
- `census/`.

## License

MIT. `@base44/sdk` and `@base44/vite-plugin` are MIT packages by their authors and are only used as dependencies or
read as references.
