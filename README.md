# REGISTAFY

**Workforce Attendance & Management**

REGISTAFY is a multi-tenant workforce operations platform. Every authorised employer, HR officer, supervisor, auditor and employee can use the product through the responsive web app, Android app, iOS app or installable PWA. Role and tenant permissions—not platform—control access.

## Product channels

- Public website and access hub: product information and distinct portal entry links.
- `/workspace` and `/workspace/login`: organisation sign-in for owners, admins, HR managers, supervisors and auditors.
- `/workspace/create`: organisation onboarding and first-owner provisioning. The endpoint is implemented but remains feature-gated until the Neon schema, provisioning functions, restricted runtime connection and grants are verified. See `docs/WORKSPACE_PROVISIONING_RUNBOOK.md`.
- `/employee` and `/employee/login`: employee sign-in entry point.
- `apps/web`: responsive portal hub and organisation/employee authentication entry routes.
- `apps/employee`: employee PWA shell; its independent app delivery still needs shared auth and membership integration.
- Android: native role-aware app for employees and organisation users; native location, secure storage and Play Integrity integrations are planned.
- iOS: native role-aware app for employees and organisation users; native location, secure storage and App Attest evaluation are planned.
- `supabase/migrations`: legacy Supabase-specific draft only; do not apply to Neon.
- `docs/NEON_DATABASE_SETUP.md`: secure Netlify Function to Neon connection setup and verification status.
- `docs/MULTI_PLATFORM_ARCHITECTURE.md`: accepted multi-platform architecture and delivery plan.

## Core architecture rule

All four access channels share one identity system, tenant model, permission model, attendance engine, geofence evaluator and audit trail. Clients collect input and platform evidence; the server validates permissions, time, device status, shift policy, location and idempotency before accepting attendance events.

## Run locally

Requirements: Node.js 20.19+ and pnpm 10+.

```bash
pnpm install
pnpm dev
pnpm dev:employee
pnpm build
pnpm build:employee
```

## Current implementation status

The web portal uses Neon Managed Auth for identity sign-in and server-side JWT verification. Organisation membership lookup and first-owner provisioning endpoints are implemented, but workspace access remains deliberately feature-gated pending Neon schema and least-privilege runtime verification. Employee activation/invitations and complete role-specific operational APIs are still outstanding. The organisation-create page is explicitly disabled until server-side provisioning is ready. The employee PWA remains a shell and is not yet integrated with shared employee membership or attendance services. No real attendance event is submitted.

The PWA currently caches only the app shell. It does not queue or synchronise offline attendance. The existing Capacitor configuration is preparatory; no signed Android APK/AAB or iOS build has been produced. Native location, secure storage, Play Integrity and App Attest require implementation and physical-device testing.

## Security and geofencing

The legacy migration under `supabase/migrations` was written for Supabase and must not be applied to Neon. Neon-native core schema and tenant RLS migrations are prepared under `db/migrations`; do not assume they are installed until verified in the Neon SQL Editor. Follow `docs/WORKSPACE_PROVISIONING_RUNBOOK.md` before enabling workspace creation. Neon Managed Better Auth is enabled and wired into the web portal for identity sign-in; REGISTAFY membership and role authorisation are still pending. See `docs/NEON_AUTH_AND_TENANCY.md` and `docs/NEON_DATABASE_SETUP.md`. The initial Netlify database health function performs only a read-only `SELECT 1` and does not create or modify data.

Geofence decisions must be server-side and consider the configured circular or polygon boundary, location freshness, horizontal accuracy, site assignment, shift policy and risk evidence. A GPS point inside a boundary is not proof of identity or physical presence. Ambiguous evidence must follow a transparent pending/review policy.

This is a starting point, not a production security certification. It requires SQL review, automated cross-tenant and role-escalation tests, security testing, operational hardening and deployment validation before real employee data is loaded.

## Delivery milestones

1. Redesign the responsive web/PWA experience around role-aware navigation and a shared design system.
2. Implement authentication, tenant provisioning, membership and permission enforcement.
3. Implement server-authoritative attendance commands, geofence evaluation, idempotency and append-only audit.
4. Build organisation and employee workflows with shared API contracts.
5. Deliver native Android and iOS clients with platform-specific security and location integrations.
6. Add cross-platform automated tests, release pipelines, monitoring, backups and field validation.

No production capability should be inferred from the clickable prototype or current preview screens.