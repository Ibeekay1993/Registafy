# REGISTAFY multi-platform architecture

## Product decision
Every authorised user—employer, HR, supervisor, auditor or employee—can use REGISTAFY through the responsive web app, Android app, iOS app and installable PWA. Platform access does not grant permissions. The authenticated identity, active tenant membership, role grants and server policy determine access.

## Product surfaces
1. Public website and access hub: product information, secure sign-in, official app links and installation guidance.
2. Role-aware web app: full management and employee self-service, responsive from desktop to mobile browser.
3. PWA: installable web client for all roles; same routes and permissions as web, with clearly labelled capability differences.
4. Android app: role-aware native client; native location, secure storage, Play Integrity and notification integrations.
5. iOS app: role-aware native client; native location, secure storage, App Attest evaluation and notification integrations.
6. Shared backend: identity, tenant membership, authorisation, attendance commands, geofence evaluation, device trust, audit, reporting and notifications.

## Reference architecture

```text
Public Website / Access Hub
          |
          +--------------------+
          |                    |
   Responsive Web App       Installable PWA
          |                    |
   Android Native App      iOS Native App
          |                    |
          +---------+----------+
                    |
       Shared API / Application Services
                    |
   +----------------+-------------------+
   |                |                   |
 Identity &     Attendance &         Tenant / Role
 Sessions       Geofence Engine      Authorisation
   |                |                   |
   +----------------+-------------------+
                    |
      Neon PostgreSQL + private object storage
                    |
       Append-only audit / monitoring
```

## Client responsibility boundaries
Clients authenticate, display role-appropriate workflows, collect user input and platform evidence, and submit commands. Clients do not decide whether an attendance event is valid, calculate authoritative work time, grant permissions, or write authoritative attendance records directly.

The server validates identity/session state, tenant membership, role, device binding policy, idempotency, server time, shift rules, location freshness/accuracy, geofence geometry, integrity verdicts and risk policy. It then records an append-only event and returns a definitive or pending/review result.

## Role and access model
- Platform operator: tightly controlled platform-level support and tenant lifecycle.
- Organisation owner/admin: tenant configuration, role grants, people, sites, shifts, policies and billing.
- HR/operations: assigned workforce and attendance operations.
- Supervisor: only assigned teams/sites and permitted review actions.
- Auditor/payroll: read/reconcile/export privileges as separately granted.
- Employee: own profile, schedule, attendance, leave and correction requests.
- Multiple roles are possible only through explicit grants. Tenant and active role context must be visible. Privileged role changes, impersonation and support access require step-up verification and audit.

## Geofencing and attendance
- Sites own versioned circular or polygon geofence definitions and policy parameters.
- Native clients request a fresh location fix and submit coordinates, accuracy, capture timestamp and supported integrity evidence.
- Web/PWA submit only the location evidence the browser can provide; they must not claim native device attestation.
- Server evaluates site assignment, active shift, boundary inclusion, configured tolerance, accuracy, freshness, duplicate/replay, device status and applicable integrity policy.
- Boundary uncertainty, poor accuracy, stale fixes or suspicious signals result in a policy-defined pending, blocked or human-review state.
- Attendance events are append-only. Corrections are separate, reasoned, linked and audited.
- Location is not proof of identity. Identity proof and location evidence are separate controls.

## Native security
Android: Play Integrity token verification on the server, installation keypair/secure storage, controlled app signing and release, native location APIs and tested permission lifecycle.

iOS: evaluate and implement App Attest with server-side verification, secure key storage, native location APIs and tested permission lifecycle. App Store/TestFlight signing and distribution are separate from web hosting.

Neither platform's integrity APIs should be described as absolute proof that a device is safe. Treat verdicts as risk evidence and design accessible recovery and review paths.

## PWA and offline
PWA is a first-class channel, not a separate product. It shares authentication, tenant/role routing, design system and API contracts. Offline access is bounded. Any queued attendance event remains visibly pending until server validation. PWA cannot claim hardware-backed device identity or integrity capabilities unavailable to the browser.

## Distribution and hosting
- Netlify can host the public website, responsive web app and PWA as static frontend builds.
- Android APKs are built and signed through a controlled CI/release process, then distributed from an official HTTPS download page and/or Google Play.
- iOS binaries are signed and distributed through TestFlight/App Store; they are not installed by downloading an APK-like file from the website.
- All clients use environment-specific public API configuration. Privileged secrets remain server-side.
- Preview, staging and production environments use separate backend projects or isolated environments and data.

## Delivery sequence
1. Rework product navigation and design system around role-aware responsive web/PWA.
2. Define shared API contracts, role/permission matrix and platform capability matrix.
3. Complete backend identity, tenant authorisation and authoritative attendance/geofence services.
4. Deliver web/PWA parity for all role workflows with clear browser capability constraints.
5. Build Android native client and validate location, device trust, secure storage and release pipeline.
6. Build iOS native client and validate location, App Attest, secure storage and TestFlight pipeline.
7. Run end-to-end security and field tests across all four channels before production claims.

## Non-goals
- Four independent databases or attendance engines.
- Treating a PWA as equivalent to native device assurance.
- Trusting client-side GPS, device time, role claims or attendance status.
- Automatically rejecting or disciplining staff solely from a location or integrity risk score.
