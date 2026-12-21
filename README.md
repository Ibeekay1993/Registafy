# REGISTAFY

**Workforce Attendance & Management**

REGISTAFY is a multi-tenant workforce operations platform. Every authorised employer, HR officer, supervisor, auditor and employee can use the product through the responsive web app, Android app, iOS app or installable PWA. Role and tenant permissions—not platform—control access.

## Product channels

- Public website and access hub: product information, sign-in and official app distribution links.
- `apps/web`: role-aware responsive web application foundation.
- `apps/employee`: current employee-first PWA prototype; planned to evolve into the role-aware installable web client.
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

The organisation console and employee PWA are frontend previews using illustrative sample data. They are not yet connected to live authentication, tenant records, GPS, biometrics, device integrity or an attendance API. No real attendance event is submitted.

The PWA currently caches only the app shell. It does not queue or synchronise offline attendance. The existing Capacitor configuration is preparatory; no signed Android APK/AAB or iOS build has been produced. Native location, secure storage, Play Integrity and App Attest require implementation and physical-device testing.

## Security and geofencing

The legacy migration under `supabase/migrations` was written for Supabase and depends on `auth.users`, `auth.uid()` and Supabase RLS assumptions. It is not compatible with the current Neon setup and must not be applied. The Neon-compatible schema, identity provider and server-side tenant authorisation model must be reviewed before creating application tables. The initial Netlify database health function performs only a read-only `SELECT 1` and does not create or modify data.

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