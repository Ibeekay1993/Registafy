# Registafy decision log

| ID | Decision | Status |
|---|---|---|
| D-001 | Employee Android, employee PWA, organisation web console and platform control plane share one backend and domain model | Accepted |
| D-002 | Nigeria-first; default tenant timezone Africa/Lagos, configurable per tenant | Accepted baseline |
| D-003 | Multi-tenant SaaS with strict tenant isolation | MUST |
| D-004 | React + TypeScript + Vite for web surfaces | Blueprint recommendation |
| D-005 | Android-first; evaluate Capacitor versus native shell with a technical spike | Open |
| D-006 | Vite PWA fallback; server policy remains authoritative | Accepted baseline |
| D-007 | Supabase/PostgreSQL initially; server-side functions/API for critical operations | Blueprint recommendation |
| D-008 | Modular monolith before microservices | Accepted |
| D-009 | Vetted face verification/PAD provider; no home-grown production matcher | Accepted principle; provider open |
| D-010 | One active device per employee and one active employee per device | MUST |
| D-011 | Offline attendance stays pending until server validation | MUST |
| D-012 | Risk signals are evidence, not standalone proof of misconduct | MUST |
| D-013 | Attendance is append-only; corrections are linked audit records | MUST |
| D-014 | No payroll compliance claim before specialist validation | Accepted |

## Open decisions before production
1. Android approach after testing camera, location, secure storage, Play Integrity and offline/background behaviour.
2. Auth provider, MFA/passkeys and recovery model.
3. Face verification/PAD provider, privacy, fairness, accuracy and data-residency due diligence.
4. Hosting/database region, backups, disaster recovery and support access.
5. First pilot vertical and geofence/QR/NFC policies.
6. Employee notices, non-face alternative, retention and DPIA with Nigerian counsel.
7. Whether iOS is in initial scope; blueprint prioritises Android and PWA.
8. Service-level objectives and privacy-preserving analytics.