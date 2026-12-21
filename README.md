# REGISTAFY

Workforce attendance and management for organisations and their employees.

## Workspace

- `apps/web`: organisation web console (Vite + React + TypeScript).
- `apps/employee`: employee mobile-first web app/PWA foundation.
- `apps/employee/capacitor.config.ts`: starting point for evaluating an Android wrapper.
- `supabase/migrations`: initial tenant-aware PostgreSQL schema and row-level security policies.
- `docs/`: product requirements, prototype gap analysis and architecture decisions.

## Run locally

Requirements: Node.js 20.19+ and pnpm 10+.

```bash
pnpm install
pnpm dev              # organisation console: http://localhost:5173
pnpm dev:employee     # employee app: http://localhost:5174
pnpm build
pnpm build:employee
```

## Current implementation status

The organisation console and employee app are frontend previews using illustrative sample data. Search and local navigation work, but the applications are not connected to authentication, tenant records, GPS, biometrics, device integrity or an attendance API. No real attendance event is submitted.

The employee PWA has a web app manifest and basic app-shell caching. This does not implement offline attendance capture or synchronisation. Offline attendance must remain pending until server validation.

The Capacitor configuration is a starting point only; no Android APK/AAB has been built or signed. Native camera, location, secure storage and Play Integrity require implementation and physical-device testing.

## Security architecture

The initial migration establishes tenant-scoped entities, RLS policies and unique active employee/device binding constraints. Sensitive writes (attendance, device binding, reviews and audit events) intentionally have no authenticated-client write policies. They must be implemented through trusted server-side operations with validation, idempotency and audit logging.

This migration is a starting point, not a production security certification. It requires SQL review, automated cross-tenant tests, service-role isolation, operational hardening and deployment validation before real employee data is loaded.

## Next engineering milestones

1. Run CI builds and correct any compile issues.
2. Provision Supabase environments and test tenant isolation/RLS.
3. Implement server-authoritative attendance command/API, idempotency and append-only audit.
4. Implement authentication, invitations, membership provisioning and session revocation.
5. Build site/shift/employee CRUD and exception-review workflows.
6. Spike Android camera, location, secure storage and Play Integrity.
7. Complete biometric/PAD provider due diligence before integration.
8. Add automated unit/integration/e2e tests, deployment environments, monitoring and restore drills.

See `docs/PRODUCT_REQUIREMENTS.md` and `docs/DECISIONS.md`.
