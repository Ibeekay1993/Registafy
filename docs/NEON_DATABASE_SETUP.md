# REGISTAFY Neon database connection

## Current database
REGISTAFY has a dedicated Neon PostgreSQL project. The SQL Editor's read-only check confirmed that the database responds. That does not, by itself, prove that the deployed application can connect.

## Connection architecture
- The Vite web/PWA frontend is static and must never connect directly to PostgreSQL.
- Netlify hosts the web frontend and a server-side Netlify Function.
- The function reads the private `DATABASE_URL` environment variable at runtime and uses Neon's serverless PostgreSQL driver over HTTPS.
- The browser calls the function endpoint. No database hostname, username, password, or privileged key is returned to the browser.
- The first endpoint, `GET /api/db-health`, runs only `SELECT 1`. It creates no tables and changes no records.

## Secret configuration in Netlify
Configure the value only after the function code is deployed and before running the live endpoint test.

1. Open the REGISTAFY site in Netlify.
2. Go to **Project configuration → Environment variables**.
3. Add a site variable named exactly `DATABASE_URL`.
4. Paste the pooled connection string copied from the REGISTAFY Neon project (choose the `production` branch and the pooled connection option).
5. Select the Functions scope if Netlify offers scope selection. Use the Production deploy context for this first test. Do not add this variable to `netlify.toml`, GitHub, a committed `.env` file, or any variable prefixed with `VITE_`.
6. Save the variable and trigger a new production deploy. Netlify applies environment-variable changes to new deploys.
7. After the deploy completes, open `/api/db-health` on the deployed REGISTAFY site. A successful response is `{"ok":true,"database":"connected"}`. A failure response does not expose the underlying connection error or secret.

If the Netlify plan does not offer variable scopes, keep the value in Netlify's environment-variable UI, never in source code or `netlify.toml`, and ensure frontend code does not reference it. The function is the only application component that should read it.

## What to copy from Neon
Use the connection string for the REGISTAFY project's `production` branch, preferably the pooled connection string (its host typically includes `-pooler`). Do not send the value in chat or commit it. If the credential is rotated again, update the Netlify variable and redeploy.

## Current implementation boundary
The health endpoint verifies only that the function can execute a read-only query against Neon. It does not implement user authentication, tenant provisioning, application CRUD, attendance, or production authorisation.

The Neon-native schema is now prepared under `db/migrations/`:
1. `202612210002_neon_core_schema.sql` — organisations, memberships, employees, sites, shifts, assignments, append-only attendance and audit tables.
2. `202612210003_neon_tenant_rls.sql` — tenant-scoped PostgreSQL row-level security policies and role checks.
3. `202612210004_organization_provisioning.sql` — server-only organisation creation and current-user organisation discovery functions.
4. `202612210005_neon_runtime_grants.sql` — least-privilege grants for the dedicated runtime role (requires that role to exist first).

These files are committed but have **not** been applied to Neon. Review and apply 002, 003 and 004 in order as the Neon project owner; create the runtime role; then apply 005. Do not run the Supabase migration.

## Runtime database role — required before application queries
The existing health check was tested using the connection configured in Netlify. That connection may use the Neon project owner role. It is acceptable for the read-only connectivity check, but must not become the application runtime credential.

Before enabling application CRUD:
1. Create a separate Neon role named `registafy_runtime` with its own password in the Neon Console.
2. Use its pooled connection string for the Netlify runtime `DATABASE_URL` only after the schema and grants are ready.
3. Do not make this role an owner, superuser or migration administrator.
4. Apply `202612210005_neon_runtime_grants.sql` as the project owner. This grants schema usage and EXECUTE only on the two reviewed SECURITY DEFINER functions. It intentionally grants no direct table or sequence privileges.
5. Replace Netlify's `DATABASE_URL` with the pooled connection string for `registafy_runtime`. Keep the owner connection only in Neon Console for migrations.
6. Keep `REGISTAFY_ACCESS_ENABLED=false` until migrations 002–005 are applied and the runtime-role connection is confirmed. Then enable it and redeploy.
7. Never expose either connection string in frontend code or chat.

A table owner can bypass ordinary row-level security. Therefore, merely enabling RLS while the application connects as the table owner is not sufficient.

## Migration warning
The existing file under `supabase/migrations/` is a Supabase-oriented draft. It references Supabase's `auth.users`, `auth.uid()`, and Supabase-specific RLS assumptions. It is **not** a Neon migration and must not be run against the Neon database.

## Verification status
- Neon SQL Editor read-only query: verified by the project owner.
- Netlify function source and routing: deployed.
- Netlify-to-Neon read-only health check: verified; endpoint returned `{"ok":true,"database":"connected"}`.
- Neon-native core schema and RLS migration files: committed, not yet applied.
- Neon Managed Auth: enabled on the production branch; the web client integration and Netlify JWT-verification endpoint are now implemented in source.
- Netlify server-side Neon Auth URL and JWKS variables were previously configured by the project owner; leave those existing values unchanged.
- The application currently has no public sign-up screen. Sign-in does not grant organisation access; membership and role checks remain pending.
- Application CRUD and attendance commands: not implemented.
- Cross-tenant and role-escalation tests: not yet run.


## Neon Auth environment variables for Netlify

The production branch already has Managed Better Auth enabled. The web app uses the public `VITE_NEON_AUTH_URL` value already present in Netlify. The server-side verification function additionally requires:

| Key | Scope | Value |
|---|---|---|
| `NEON_AUTH_BASE_URL` | Functions, Runtime | Exact Auth base URL for the production branch from Neon |
| `NEON_AUTH_JWKS_URL` | Functions, Runtime | Exact JWKS URL for that same production branch |

Do not put either server-side value in a `VITE_` variable or frontend source. Do not guess the JWKS path; copy the exact URL shown/provided by Neon. After saving these variables, trigger a new Netlify production deploy so the function receives them.

The `/api/auth/session` endpoint verifies the bearer JWT signature, issuer and EdDSA algorithm, then returns only the verified subject. It does not yet perform an organisation membership lookup or permit access to workforce data. The current frontend compares the returned subject with the signed-in Neon session user ID.

The Neon Auth SDK sign-in path and server-side JWT verification are implemented in source. A live sign-in and membership lookup still require an actual account test after deployment and activation.

## Portal access API — activation gate

The Netlify function `netlify/functions/portal-access.mts` implements:
- JWT signature, issuer, audience, expiry and subject verification using the configured Neon JWKS.
- GET membership discovery through `app.list_my_organizations()` with the verified subject set transaction-locally.
- Server-derived dashboard path mapping for owner, admin, HR manager, supervisor, auditor and employee.
- POST organisation creation through `app.create_organization(...)`; the email is taken from verified JWT claims and requires `email_verified === true`.
- Generic error responses; no SQL errors or secrets are returned to clients.

The endpoint is intentionally disabled unless the server-only Netlify variable `REGISTAFY_ACCESS_ENABLED=true` is set. Leave it false until the schema migrations are applied, the non-owner runtime role is created and granted, and Netlify `DATABASE_URL` is replaced with that role's pooled connection. Do not enable it while the existing owner connection is configured as runtime.

Route: `/api/portal-access`. GET lists only active memberships belonging to the verified identity. Optional `portal=workspace` or `portal=employee` filters which role classes may enter that portal. An optional `organizationId` must match one of the verified user's active memberships. POST creates the organisation and first owner membership atomically via the database function.

Activation remains incomplete until the owner has applied the migrations and the runtime role is connected; CI success cannot prove database activation.


## One-file initial setup option

For a single SQL Editor execution, use [`db/REGISTAFY_NEON_INITIAL_SETUP.sql`](../db/REGISTAFY_NEON_INITIAL_SETUP.sql). It combines migrations 002, 003 and 004 in dependency order inside one transaction. Run it once as the Neon project migration owner. It does not create `registafy_runtime` or apply migration 005; those remain a separate step after the runtime role has been created in Neon Console.
