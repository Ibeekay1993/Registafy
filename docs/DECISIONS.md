# Registafy decision log

| ID | Decision | Status |
|---|---|---|
| D-001 | One role-aware REGISTAFY product is available through web, Android, iOS and PWA; all channels share one backend and domain model | Accepted |
| D-002 | Nigeria-first; default tenant timezone Africa/Lagos, configurable per tenant | Accepted baseline |
| D-003 | Multi-tenant SaaS with strict tenant and role isolation | MUST |
| D-004 | React + TypeScript + Vite for web/PWA surfaces | Accepted baseline |
| D-005 | Native Android and iOS clients are in product scope; implementation technology follows capability spikes | Accepted direction; implementation choice open |
| D-006 | PWA is a first-class installable web channel for all roles, with explicit native capability limitations | Accepted |
| D-007 | Dedicated Neon PostgreSQL for REGISTAFY; Netlify server-side functions/API for critical operations | Accepted implementation direction |
| D-008 | Modular monolith before microservices | Accepted |
| D-009 | Vetted face verification/PAD provider; no home-grown production matcher | Accepted principle; provider open |
| D-010 | One active personal device per employee where enabled; one active employee per device | MUST where policy enabled |
| D-011 | Offline attendance stays pending until server validation | MUST |
| D-012 | Risk signals are evidence, not standalone proof of misconduct | MUST |
| D-013 | Attendance is append-only; corrections are linked audit records | MUST |
| D-014 | No payroll compliance claim before specialist validation | Accepted |
| D-015 | Role and permission—not client platform—determine accessible workflows | Accepted |
| D-016 | Geofence evaluation, attendance policy and authoritative timestamps are server-side across every channel | MUST |
| D-017 | Public website, web application and native app distribution are distinct delivery surfaces connected to the same product | Accepted |\n| D-018 | Neon Managed Better Auth provides identity; REGISTAFY-owned memberships and workforce roles provide tenant authorisation | Accepted direction; enablement and integration pending |

## Open decisions before production
1. Native implementation choice after Android/iOS capability spikes for camera, location, secure storage, attestation, background behaviour and offline capture.
2. Auth provider, MFA/passkeys and recovery model.
3. Face verification/PAD provider, privacy, fairness, accuracy and data-residency due diligence.
4. Hosting/database region, backups, disaster recovery and support access.
5. First pilot vertical and per-site geofence/QR/NFC policies.
6. Employee notices, non-face alternative, retention and DPIA with Nigerian counsel.
7. Android official APK signing/release pipeline and Google Play release ownership.
8. Apple developer account, signing, TestFlight and App Store release ownership.
9. Service-level objectives and privacy-preserving analytics.
10. Platform capability matrix: which features are available, degraded or unavailable on web/PWA versus native clients.

## Implementation guardrails
- Do not fork attendance business rules into separate platform implementations. Clients collect input and render results; the server owns decisions.
- Do not let platform-specific UI imply stronger security than the evidence supplied by that client.
- Keep tenant context explicit in routing and API contracts; enforce it independently on the server.
- Preserve accessible workflows for users who cannot or do not wish to use face verification, subject to approved policy and risk review.
- No production release until automated cross-tenant, role-escalation, replay, geofence-boundary and device-revocation tests pass.
