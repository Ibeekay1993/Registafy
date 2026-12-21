# REGISTAFY

**Workforce Attendance & Management**

REGISTAFY is a multi-tenant workforce operations platform. Every authorised employer, HR officer, supervisor, auditor and employee can use the product through the responsive web app, Android app, iOS app or installable PWA. Role and tenant permissions—not platform—control access.

## Product channels

- Public website and access hub: product information, sign-in and official app distribution links.
- `apps/web`: responsive web application shell; currently shows a signed-out setup state until authentication and organisation provisioning are enabled.
- `apps/employee`: employee PWA shell; currently shows a signed-out state until shared authentication and employee membership are enabled.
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

The organisation console and employee PWA no longer display illustrative people, names, metrics, shifts or attendance records. Both currently show an honest signed-out setup state. They are not yet connected to live authentication, tenant records, GPS, biometrics, device integrity or an attendance API. No real attendance event is submitted.

The PWA currently caches only the app shell. It does not queue or synchronise offline attendance. The existing Capacitor configuration is preparatory; no signed Android APK/AAB or iOS build has been produced. Native location, secure storage, Play Integrity and App Attest require implementation and physical-device testing.

## Security and geofencing

The legacy migration under `supabase/migrations` was written for Supabase and must not be applied to Neon. Neon-native core schema and tenant RLS migrations are now prepared under `db/migrations`, but have not yet been applied. Neon Managed Better Auth is the selected identity direction; it is not yet enabled or wired into the app. See `docs/NEON_AUTH_AND_TENANCY.md` and `docs/NEON_DATABASE_SETUP.md`. The initial Netlify database health function performs only a read-only `SELECT 1` and does not create or modify data.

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