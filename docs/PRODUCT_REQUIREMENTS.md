# Registafy product requirements baseline

Source: Registafy Product Blueprint v1.2 (20 December 2026), extended by the accepted multi-platform decision in December 2026. This is a requirements baseline, not a legal opinion or vendor certification.

## Product strategy
Nigeria-first, multi-tenant workforce attendance and operations SaaS. Initial target: SMEs and multi-site operators with approximately 20–500 staff. Initial wedge: trusted attendance, shift rules, device identity, worksite evidence, exception management and payroll-ready exports. Never market as fraud-proof.

## Multi-platform product rule
REGISTAFY is one role-aware product available through four access channels: responsive web app, Android app, iOS app and installable PWA. All organisation users and employees may use any supported channel. Permissions, tenant membership and policy—not the device or channel—determine what a person can see and do.

- Employer, HR, supervisor and auditor users can access their authorised management workflows on web, Android, iOS and PWA.
- Employees can access their authorised self-service and attendance workflows on web, Android, iOS and PWA.
- A person may hold more than one role where explicitly granted; the active workspace and role context must be visible and switching must be audited where security-relevant.
- The web experience is responsive and role-aware. Native mobile applications provide platform-specific capabilities such as stronger location acquisition, secure key storage, app/device attestation and native notifications.
- The PWA is an installable web delivery channel, not a separate data product and not a substitute for native platform APIs. Feature availability and limitations must be clearly disclosed.
- All channels use the same identity, tenant, policy, attendance and audit services. No channel may bypass server-side authorisation or attendance validation.

## Product surfaces
- Public website and app access hub: product information, sign-in entry points, supported-platform guidance and official Android download / iOS distribution links.
- Role-aware web app: organisation administration, workforce operations, employee self-service and permitted attendance actions.
- Android application: role-aware employer and employee experiences with native location, secure storage, app integrity and notification capabilities.
- iOS application: role-aware employer and employee experiences with native location, secure storage, App Attest evaluation and notifications where supported.
- PWA: installable responsive web experience for all roles, with capability-aware fallbacks and bounded offline behaviour.
- Platform control plane: tenant provisioning, plan entitlements, platform health, abuse controls and justified, time-boxed support access.
- Optional kiosk/supervisor mode is a separate operating mode with explicit policy and audit controls; it does not silently weaken one-person/one-device rules.

## Organisation and employee workflows
Workspace creation with verified business contact; tenant timezone defaults to Africa/Lagos but is configurable. Configure branches/sites and geofences, departments, teams, roles, managers, CSV/XLSX employee import with preview and duplicate detection, shifts, grace periods, breaks, overtime, overnight rules, approval routes and employee invitations. Employee lifecycle: invited, active, suspended, on leave, terminated and archived. Preserve historical attendance context on transfers. Employees can view their own records, request corrections, submit leave, see schedules and download statements.

## Attendance decision flow
Authenticate; check account/device/session; obtain fresh location with accuracy and timestamp; evaluate geofence and policy on the server; perform required face verification; validate shift window, duplicate event, device state, integrity verdict, location quality and rate limits; write immutable server event; return authoritative result. Flag ambiguous events for explainable review. Corrections append a new audit event; never destructively overwrite the original. The same server decision service is used regardless of channel.

## MUST invariants
1. One employee has at most one active authorised personal device where that policy is enabled; one device has at most one active employee binding.
2. New-device enrolment and account transfer require live identity proof and presentation-attack detection (PAD) where the approved policy requires it. Password alone is insufficient for a protected transfer.
3. Logout revokes server session and device association where applicable. Lost-device recovery is server-controlled, step-up verified and audited.
4. All bind/release/transfer/failure/recovery/revocation transitions are audited.
5. Use installation keypairs where supported; do not rely on IMEI/serial as sole device identity. Verify Android Play Integrity server-side; evaluate Apple App Attest server-side for iOS.
6. Server time and policy are authoritative. Attendance events are append-only; corrections are linked records.
7. GPS, IP, app integrity and behaviour are evidence, not standalone proof of misconduct. Human review and reason codes are required.
8. Offline events remain pending until server validation; never silently backdate or show false success.
9. Tenant isolation and role-based access are enforced server-side across API, database, storage, exports, search, realtime and background jobs, regardless of client channel.
10. Biometric/location processing is purpose-limited, minimised, protected and subject to Nigerian privacy review.
11. No client, including native apps, receives privileged service-role credentials or can write authoritative attendance records directly.
12. Web/PWA capability gaps must never be disguised as native device assurance; the server applies explicit policy based on the evidence actually available.

## Workforce features
Support grace periods, early clock-in windows, breaks, paid/unpaid time, overtime thresholds, public holidays, leave types/balances/accruals/requests/approvals, attendance regularisation with reason/evidence, overtime approvals and configurable payroll exports. Do not claim payroll compliance before country-specific validation. Later candidates: tasks, incidents, assets, training acknowledgements and announcements.

## Technical baseline
- Web/PWA: React + TypeScript + Vite, shared design system, responsive accessible role-aware routing and installable PWA.
- Mobile: shared domain contracts and design tokens; native Android and iOS clients (or a cross-platform shell only after capability spikes prove location, secure storage, attestation, background behaviour and accessibility meet requirements).
- Backend/database: Supabase/PostgreSQL initially; modular server-side API/Edge Functions for authoritative operations. Modular monolith before microservices.
- Authentication: managed auth with MFA/passkeys where supported, tenant membership, role/permission checks and revocable sessions.
- Device trust: Android Play Integrity and Apple App Attest evaluated and verified server-side; device binding and recovery are server-controlled.
- Geofencing: server-side evaluation of tenant-owned circular or polygon worksite boundaries; capture freshness, horizontal accuracy, policy radius/tolerance, location source and integrity signals. Do not equate an inside-geofence result with proof of identity or presence.
- Biometrics: vetted face verification and presentation-attack-detection provider; do not build a production matcher from scratch.
- Observability: structured operational logs, metrics, traces, alerts and a separate tamper-evident security audit trail.
- Distribution: web/PWA hosted independently from native app stores; Android APK distribution only from a verified official HTTPS domain and signed release pipeline; Google Play and Apple App Store/TestFlight releases have separate signing and review workflows.

## Core entities and constraints
Tenants, users, memberships, role grants, employees, sites, geofence geometries, shifts, roster assignments, devices, employee-device bindings, sessions, face verifications, attendance events, attendance reviews, security events and subscriptions. Enforce tenant-consistent relationships, unique active bindings in both directions where policy applies, unique idempotency keys, transactional device transfers, session revocation checks on sensitive writes, append-only attendance and audit events for exports/privileged actions.

## Geofence and location policy
Support circular and polygon geofences; configurable per-site entry tolerance, allowed accuracy threshold, location freshness, shift windows and review behaviour. Persist only the minimum evidence required for the stated purpose and retention policy. Handle boundary uncertainty explicitly. Location denial, stale fixes, poor accuracy, spoofing indicators and unavailable location produce a policy-defined pending/blocked/review state—not an invented successful check-in. Provide accessible exception and supervisor review paths with reason codes. Test boundary conditions, GPS drift, multi-site overlap and spoofing signals on physical devices.

## Offline envelope
Bounded signed queue with device key, local capture time, location capture time, nonce and monotonic sequence. Backend validates freshness, replay, device status and time drift. UI displays pending until validated. Offline support differs by platform and must be documented; PWA must not claim hardware-backed device assurance it cannot provide.

## Privacy
Complete DPIA before high-risk biometric/location processing; define controller/processor roles, lawful basis and sensitive-data condition with Nigerian counsel; transparent employee notices and fallback; minimal location capture; retention/deletion; vendor/subprocessor and cross-border assessment; employee rights; fairness/accessibility tests; incident response. Employment consent alone must not be assumed sufficient.

## Phased delivery
Phase 0 discovery and architecture (workflow validation, privacy mapping, provider evaluation and pilot commitments); Phase 1 secure role-aware web/PWA MVP and shared server attendance service; Phase 2 Android and iOS native clients with platform assurance; Phase 3 leave/corrections/roster/notifications/offline/payroll exports; Phase 4 billing, commercial release, security and operational readiness; Phase 5 demand-led integrations and expansion. The sequence may overlap only where shared contracts and test coverage are stable.

## Acceptance tests
Test role and tenant isolation on every channel; one-to-one device binding where enabled; account-switch identity proof/PAD; race-safe registration; revocation on sensitive writes; server timestamp authority; replay/idempotency; stale/poor/outside geolocation handling; polygon boundary and GPS drift; no password-only fallback after PAD failure; audit of overrides/transfers/exports; cross-tenant isolation; employee self-service/correction decisions; pending offline events; and parity of server-side policy across web, PWA, Android and iOS.

Scope boundary: this baseline is not a finished software specification, legal opinion, security certification, market-size study or proof of competitor quality.
