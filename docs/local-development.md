# Sprint 0 local development

This guide covers the reproducible local platform only. Product modules and production integrations are intentionally not implemented in Sprint 0.

## Prerequisites

- Node.js 22 or newer
- npm 11 or newer
- Docker Desktop running
- Docker-compatible Supabase CLI is installed from this project at the pinned version 2.115.0; a global CLI is not required
- PostgreSQL client (`psql`) is useful for diagnostics but is not required by the scripts

The repository path contains spaces, so run commands from the project directory and use the package scripts below rather than copying unquoted paths into shell commands.

## First-time setup

```powershell
Copy-Item .env.example .env.local
npm install
npm run db:start
npm run db:status
```

Copy the local `Publishable` and `Secret` values printed by `npm run db:status` into `.env.local`. Keep the secret value server-only; never prefix it with `NEXT_PUBLIC_` or commit `.env.local`.

The package scripts use the pinned project-local Supabase CLI through `npx --no-install`; this prevents a different global CLI version from silently changing local database behavior.

## Daily workflow

```powershell
npm run dev                 # Next.js at http://127.0.0.1:3000
npm run db:start            # local API/Auth/PostgreSQL/Studio/Edge runtime
npm run db:status
npm run db:stop
npm run db:reset            # rebuild migrations and apply supabase/seed.sql
npm run db:seed             # deterministic reset + seed; equivalent to db:reset in Sprint 0
npm run db:migration:new -- name_here
npm run functions:serve     # local Supabase Edge Functions
```

The authoritative migration history is `supabase/migrations/`. Drizzle describes the persistence shape and provides typed access; `drizzle-kit push` is deliberately not configured.

## Reset gate

The repository previously used a globally installed Supabase CLI 2.75.0. During `db reset`, that CLI restarted Storage and immediately probed through Kong while the Storage upstream was still unavailable; Kong logged `connection refused` and returned 502. The migration and seed had already applied, but the CLI exited non-zero.

The project now pins Supabase CLI 2.115.0 as a dev dependency and all package scripts invoke it with `npx --no-install`. The local SMTP section uses the current `[local_smtp]` name. The reliable recovery sequence is:

```powershell
npm run db:stop
npm run db:start
npm run db:reset
```

After reset, verify the migration and seed directly with the local PostgreSQL URL from `npm run db:status`, then run `npm run test:integration`.

## Validation

```powershell
npm run lint
npm run typecheck
npm run test:unit
npm run test:architecture
npm run test:integration   # requires local Supabase/PostgreSQL to be running
npm run build
npm run validate           # all required local gates in CI order
```

The E2E harness is scaffolded with Playwright:

```powershell
npx playwright install chromium
npm run test:e2e
```

## Environment separation

Use separate `.env.local`, staging, and production secret stores. `.env.example` documents names only. Browser-safe configuration is limited to `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`; database URLs and `SUPABASE_SECRET_KEY` are server-only.

## Troubleshooting

- If `supabase start` fails, confirm Docker Desktop is running and retry after `supabase status` reports no active local stack.
- If the integration suite reports that PostgreSQL is unreachable, run `npm run db:start` and then `npm run db:reset`.
- If ports 54320–54324 or 3000 are already occupied, stop the owning process or change the local Supabase/Next development port deliberately and update the local environment values together.
