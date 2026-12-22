# Workspace provisioning activation runbook

This runbook is for the first controlled activation of organisation workspace creation. Do not enable the feature flag until every verification step passes.

## Current state

- Neon Managed Auth supplies identity.
- Netlify verifies the bearer JWT.
- The portal endpoint uses `REGISTAFY_RUNTIME_DATABASE_URL`, which must connect as the restricted `registafy_runtime` role.
- The owner connection `DATABASE_URL` is for the read-only database health check and controlled migration work only. Do not use it for application tenant-data requests.
- Workspace creation remains disabled until the Neon schema, provisioning functions and runtime grants are verified.

## Required Netlify variables

Set these in Netlify site configuration, server-side only:

- `DATABASE_URL`: migration-owner connection used only by the database health function.
- `REGISTAFY_RUNTIME_DATABASE_URL`: connection string for the existing `registafy_runtime` login role.
- `NEON_AUTH_BASE_URL`: exact Auth base URL from Neon.
- `NEON_AUTH_JWKS_URL`: exact JWKS URL from Neon.
- `VITE_NEON_AUTH_URL`: public Neon Auth URL used by the browser client.
- `REGISTAFY_ACCESS_ENABLED`: keep unset or `false` until the database checks below pass.

Never put a database connection string, password, owner credential or runtime credential in a `VITE_` variable, source code, GitHub, or browser storage. Do not paste credentials into chat.

## Database setup order

Run from a laptop in the dedicated Registafy Neon project, using the Neon SQL Editor and the migration-owner connection:

1. Confirm the selected project and production branch are the Registafy project.
2. Confirm the `registafy_runtime` role exists, can log in, is not a superuser, cannot create roles/databases, and has `BYPASSRLS = false`.
3. Review and run `db/REGISTAFY_NEON_INITIAL_SETUP.sql` only if the initial setup has not already been applied. It is not a general-purpose rerunnable migration.
4. Run `db/migrations/202612210005_neon_runtime_grants.sql` after the role and initial schema exist.
5. Verify that `app.organizations`, `app.organization_memberships`, `app.create_organization(text,text,text,text,text)`, and `app.list_my_organizations()` exist.
6. Verify the runtime role has EXECUTE on only the approved provisioning functions and no direct table or sequence privileges.
7. Create a connection string for the restricted runtime role in Neon and set it as `REGISTAFY_RUNTIME_DATABASE_URL` in Netlify.

Do not apply legacy Supabase migrations to Neon. Do not run the initial setup script again just to resolve an error; inspect the current database state first.

## Verification before enabling

- Confirm `/api/db-health` reports only `database: connected`. This verifies the owner health connection, not tenant provisioning.
- Verify the runtime connection can execute the two approved functions but cannot select or mutate application tables directly.
- Test owner creation using a verified Neon Auth account.
- Confirm the new organisation and owner membership were persisted exactly once.
- Confirm duplicate workspace slugs are rejected cleanly.
- Confirm an unrelated authenticated account cannot list or access that organisation.
- Confirm the response never exposes SQL, hostnames, connection strings, or credentials.

Only after these checks pass, set `REGISTAFY_ACCESS_ENABLED=true` in Netlify and redeploy. If any check fails, keep the feature disabled and investigate.

## Important limitation

A successful `/api/db-health` response does not prove that the application schema, functions, grants, JWT identity mapping, or tenant isolation are ready. Workspace creation must remain disabled until those are separately verified.
