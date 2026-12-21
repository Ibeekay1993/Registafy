# Registafy product requirements baseline

Source: Registafy Product Blueprint v1.2 (20 December 2026). This is a requirements baseline, not a legal opinion or vendor certification.

## Product strategy
Nigeria-first, multi-tenant workforce attendance and operations SaaS. Initial target: SMEs and multi-site operators with approximately 20–500 staff. Validate healthcare, education, retail/hospitality, security/facilities, field services and office SMEs before scaling. Initial wedge: trusted attendance, shift rules, device identity, worksite evidence, exception management and payroll-ready exports. Never market as fraud-proof.

## Surfaces
- Employee Android app: enrolment, identity proof, device binding, clock in/out, schedule, history, correction requests and notifications.
- Employee PWA: accessible fallback/self-service, same server policy, bounded offline support and disclosed limitations.
- Organisation web console: people, departments, sites, shifts, rosters, attendance, exceptions, reports, policies, billing and integrations.
- Platform control plane: tenant provisioning, plan entitlements, platform health, abuse controls and justified, time-boxed support access.
- Optional kiosk/supervisor mode is later-stage and has a distinct policy from one-person/one-device mode.

## Organisation and employee workflows
Workspace creation with verified business contact; tenant timezone defaults to Africa/Lagos but is configurable. Configure branches/sites and geofences, departments, teams, roles, managers, CSV/XLSX employee import with preview and duplicate detection, shifts, grace periods, breaks, overtime, overnight rules, approval routes and employee invitations. Employee lifecycle: invited, active, suspended, on leave, terminated and archived. Preserve historical attendance context on transfers. Employees can view their own records, request corrections, submit leave, see schedules and download statements.

## Attendance decision flow
Authenticate; check account/device/session; obtain fresh location with accuracy and timestamp; evaluate geofence and policy on the server; perform required face verification; validate shift window, duplicate event, device state, integrity verdict, location quality and rate limits; write immutable server event; return authoritative result. Flag ambiguous events for explainable review. Corrections append a new audit event; never destructively overwrite the original.

## MUST invariants
1. One employee has at most one active authorised device; one device has at most one active employee.
2. New-device enrolment and account transfer require live face match to enrolled identity plus presentation-attack detection (PAD). Password alone is insufficient.
3. Logout revokes server session and device association. Lost-device recovery is server-controlled, step-up verified and audited.
4. All bind/release/transfer/failure/recovery/revocation transitions are audited.
5. Use installation keypairs where supported; do not rely on IMEI/serial as sole device identity. Verify Android Play Integrity server-side. Evaluate Apple App Attest only if iOS is in scope.
6. Server time and policy are authoritative. Attendance events are append-only; corrections are linked records.
7. GPS, IP, app integrity and behaviour are evidence, not standalone proof of misconduct. Human review and reason codes are required.
8. Offline events remain pending until server validation; never silently backdate or show false success.
9. Tenant isolation is a security invariant across API, database, storage, exports, search, realtime and background jobs.
10. Biometric/location processing is purpose-limited, minimised, protected and subject to Nigerian privacy review.

## Workforce features
Support grace periods, early clock-in windows, breaks, paid/unpaid time, overtime thresholds, public holidays, leave types/balances/accruals/requests/approvals, attendance regularisation with reason/evidence, overtime approvals and configurable payroll exports. Do not claim payroll compliance before country-specific validation. Later candidates: tasks, incidents, assets, training acknowledgements and announcements.

## Technical baseline from blueprint
- Web: React + TypeScript + Vite, accessible component system.
- Android: Capacitor wrapper or native Android shell around shared UI; validate native camera/location/secure-storage/integrity needs.
- PWA: Vite service worker for app shell and bounded offline capabilities.
- Backend/database: Supabase/PostgreSQL initially; Edge Functions or dedicated API modules for authoritative operations.
- Auth: managed auth with MFA/passkeys where supported, plus custom device-binding layer and revocable sessions.
- Biometrics: vetted face verification/PAD provider; do not build a matcher from scratch.
- Observability: structured logs, metrics, traces, alerts and separate security audit trail.
Start as a modular monolith, not premature microservices.

## Core entities and constraints
Tenants, users, employees, sites, shifts, roster assignments, devices, employee-device bindings, sessions, face verifications, attendance events, attendance reviews, security events and subscriptions. Enforce tenant-consistent relationships, unique active bindings in both directions, unique idempotency keys, transactional device transfers, session revocation checks on sensitive writes, append-only attendance and audit events for exports/privileged actions.

## Offline envelope
Bounded signed queue with device key, local capture time, location capture time, nonce and monotonic sequence. Backend validates freshness, replay, device status and time drift. UI displays pending until validated.

## Privacy
Complete DPIA before high-risk biometric/location processing; define controller/processor roles, lawful basis and sensitive-data condition with Nigerian counsel; transparent employee notices and fallback; minimal location capture; retention/deletion; vendor/subprocessor and cross-border assessment; employee rights; fairness/accessibility tests; incident response. Employment consent alone must not be assumed sufficient.

## Phased delivery
Phase 0 discovery (15–20 interviews across 3–4 verticals, workflows, competitor demos, privacy mapping, provider evaluation and pilot commitments); Phase 1 secure attendance MVP; Phase 2 leave/corrections/roster/notifications/offline/payroll exports; Phase 3 billing/commercial release/security and operational readiness; Phase 4 demand-led integrations and expansion.

## Acceptance tests
Test one-to-one device binding, account-switch face proof/PAD, race-safe registration, revocation on sensitive writes, server timestamp authority, replay/idempotency, stale/poor/outside geolocation handling, no password-only fallback after PAD failure, audit of overrides/transfers/exports, cross-tenant isolation, employee self-service/correction decisions and pending offline events.

Scope boundary: this blueprint is not a finished software specification, legal opinion, security certification, market-size study or proof of competitor quality.