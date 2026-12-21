# REGISTAFY

**Workforce Attendance & Management**

Registafy is a Nigeria-first, multi-tenant workforce attendance and operations platform. The initial product wedge is trusted attendance: employee identity, authorised device, worksite evidence, shift policy, exception handling and payroll-ready records.

## Product surfaces

- **Employee Android app** — secure enrolment, identity proof, device binding, clock-in/out, schedules, attendance history, correction requests and notifications.
- **Employee PWA** — accessible fallback/self-service experience with the same server-side policy enforcement and clearly disclosed offline limitations.
- **Organisation web console** — employer onboarding, people, departments, sites, shifts, rosters, attendance, exception review, reports, payroll exports, policies and integrations.
- **Platform control plane** — tenant provisioning, plan entitlements, platform health, abuse controls and justified, time-boxed support access.

These are coordinated surfaces over one backend and one domain model, not separate products.

## Architecture baseline

The product blueprint (v1.2, 20 December 2026) recommends:

- Web: React + TypeScript + Vite, responsive and keyboard-accessible.
- Android: Capacitor wrapper or native Android shell around shared UI; evaluate native camera, location, secure storage and integrity needs.
- PWA: Vite PWA service worker for app shell and bounded offline capability.
- Backend/database: Supabase/PostgreSQL initially, with Edge Functions or dedicated API services for authoritative operations.
- Authentication: managed auth with MFA/passkeys where supported, plus a custom server-enforced device-binding layer.
- Biometrics: a vetted face verification and presentation-attack-detection provider; do not build a production matcher from scratch.

Final provider choices and deployment topology must be validated before production use.

## Non-negotiable product invariants

1. Tenant boundaries are enforced server-side and tested across reads, writes, exports, storage and realtime.
2. One employee has at most one active authorised device; one device has at most one active employee binding.
3. New-device enrolment and account transfer require live identity proof and presentation-attack detection.
4. Session/device revocation is enforced by the server on sensitive writes.
5. Server time and server policy are authoritative for attendance.
6. Attendance events are append-only; corrections are separate, reasoned and audited.
7. Offline events remain **pending** until server validation; no false confirmation or silent backdating.
8. GPS, IP, app-integrity and behavioural signals are evidence, not standalone proof of misconduct.
9. Risk flags require explainable human review; no automatic punishment based only on a score or location failure.
10. Biometric and location processing is purpose-limited, minimised, protected and subject to Nigerian privacy review.

## Delivery approach

Build in controlled phases: discovery and design validation; secure attendance MVP; operations readiness; commercial release; then demand-led expansion. Start as a modular monolith rather than premature microservices.

The first implementation milestone is a tested foundation: repository conventions, shared types/domain rules, tenant-aware data model, authentication boundaries, employee experience shell and organisation console shell. Critical attendance writes must not be implemented as direct client writes to authoritative tables.

## Source of truth

- `docs/REGISTAFY_PRODUCT_BLUEPRINT.md` — implementation requirements distilled from the approved product blueprint.
- `docs/PROTOTYPE_GAP_ANALYSIS.md` — what the employee click-through prototype demonstrates versus what still needs real implementation.
- `docs/DECISIONS.md` — architecture and product decisions, with assumptions and status.

## Current status

Repository initialisation. No production attendance, biometric, GPS, device-integrity or backend capability should be inferred from the clickable prototype. Every production claim must be backed by implementation and tests.