# Registafy

Multi-tenant workforce attendance and operations platform built with React, Vite, Netlify Functions, Neon PostgreSQL, and Neon Managed Auth.

## Surfaces

- `/` — Portal access hub
- `/workspace` and `/workspace/sign-up` — Organisation sign-in and owner registration
- `/workspace/create` — Organisation workspace provisioning (requires verified email)
- `/employee` and `/employee/sign-up` — Employee sign-in and account registration
- `/app/owner`, `/app/admin`, `/app/hr`, `/app/supervisor`, `/app/audit` — Role-scoped management workspaces
- `/employee/home` — Employee check-in (GPS + WebAuthn fingerprint/Face ID + optional camera face capture), history, early leave, and biometrics settings
- `apps/employee` — Standalone employee PWA shell linking to the employee portal

## Local development

Requirements: Node.js 20.19+ and pnpm 10+.

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm dev:employee
pnpm build
pnpm build:employee
```

## Database setup (Neon PostgreSQL)

Run these files in order in the dedicated Registafy Neon SQL Editor:

1. `db/REGISTAFY_NEON_INITIAL_SETUP.sql` (migrations 002–004) — core schema, tenant RLS, org provisioning
2. `db/REGISTAFY_NEON_ATTENDANCE_SETUP.sql` (migrations 006–009, 011, 013) — device binding, polygon geofences, hash chain, attendance command, role workspace commands, WebAuthn biometrics, and management commands
3. Create the non-owner login role `registafy_runtime` in Neon Console (with `BYPASSRLS = false`, not superuser)
4. `db/REGISTAFY_NEON_ALL_GRANTS.sql` (migrations 005, 010, 012, 014) — least-privilege `EXECUTE`-only grants
5. `db/REGISTAFY_NEON_VERIFY.sql` — read-only health & security verification query

Do not apply `supabase/migrations/`.

## Required Netlify environment variables

- `DATABASE_URL` — migration-owner connection (used only by `/api/db-health`)
- `REGISTAFY_RUNTIME_DATABASE_URL` — pooled connection for `registafy_runtime` (used by all app APIs)
- `NEON_AUTH_BASE_URL` — exact production Neon Auth base URL
- `NEON_AUTH_JWKS_URL` — exact production Neon Auth JWKS URL
- `VITE_NEON_AUTH_URL` — public Neon Auth URL for browser auth client
- `REGISTAFY_ACCESS_ENABLED=true` — enable after verifying schema and grants
- `REGISTAFY_ATTENDANCE_ENABLED=true` — enable after verifying attendance setup

Optional:
- `REGISTAFY_WEBAUTHN_RP_ID` / `REGISTAFY_WEBAUTHN_ORIGIN` — explicit WebAuthn domain overrides
- `REGISTAFY_DEV_EVIDENCE=true` — non-production testing only (ignored in production deploys)

## Verification

```bash
pnpm --filter @registafy/web typecheck
pnpm --filter @registafy/employee typecheck
pnpm --filter @registafy/web build
pnpm --filter @registafy/employee build
REGISTAFY_TEST_DB=1 DATABASE_URL=postgresql://user:pass@localhost/registafy_test python tests/db/run.py
```

## Notes on biometrics and face verification

- **Fingerprint / Face ID / Windows Hello**: Implemented end-to-end via WebAuthn platform authenticators (`/api/biometrics` + `apps/web/src/biometrics.tsx`), with server-side ES256/RS256 signature verification, RP ID & origin checks, single-use challenges, and monotonic `signCount` replay protection.
- **Face photo capture**: In-browser camera capture stores only a SHA-256 hash of the captured frame alongside the attendance event until an external vetted PAD/face-match provider (D-009) is configured.
