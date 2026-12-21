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
The health endpoint verifies only that the function can execute a read-only query against Neon. It does not implement user authentication, tenant provisioning, application CRUD, attendance, or production authorisation. Those require a separately reviewed backend and identity design.

## Migration warning
The existing file under `supabase/migrations/` is a Supabase-oriented draft. It references Supabase's `auth.users`, `auth.uid()`, and RLS assumptions. It is **not** a Neon migration and must not be run against the Neon database. A Neon-compatible schema and authentication/tenant-authorisation design must be reviewed before creating application tables.

## Verification status
- Neon SQL Editor read-only query: verified by the project owner.
- Netlify function source and routing: added to the repository.
- Netlify deployment and function runtime: pending.
- Application-to-Neon connection: pending until `DATABASE_URL` is configured in Netlify and the deployed endpoint returns success.
- Schema migration: not applied.
