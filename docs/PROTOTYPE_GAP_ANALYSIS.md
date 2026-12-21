# Employee prototype gap analysis

The supplied employee click-through prototype is a UX reference. It explicitly states that no real face, GPS or server checks run.

## Useful flows to preserve
Privacy notice; employee setup; face-enrolment/liveness presentation; device linking/sign-in; attendance home; clock in/out; outside-site block; offline scenario; phone-clock manipulation scenario; modified-app/device scenario; face failure/retry/supervisor verification; history; missing clock-out correction; profile/device move/sign-out.

## Simulated, not production
| Prototype flow | Production implementation required |
|---|---|
| Face capture/match/PAD | Vetted provider/SDK, server-verified result, PAD, privacy/retention controls and accessible fallback |
| Phone verification/login | Real managed authentication, verified contact flow, MFA/passkeys where supported and revocable sessions |
| GPS/geofence | Native location acquisition, freshness/accuracy checks and server-side geofence evaluation |
| Device trust/tamper | Android Play Integrity token verification on backend; app signing and risk handling |
| Offline attendance | Persistent bounded signed queue, nonce/sequence/idempotency and server sync validation |
| Immutable/signed record claim | Append-only server event model, permissions and audit trail |
| History/correction | Tenant-scoped API and persisted review workflow with decision reason |
| Device transfer | Server revocation, step-up identity proof, atomic replacement and audit |

## Missing product surfaces
Employer workspace/tenant provisioning; organisation console; platform control plane; employee directory; departments/roles/sites/geofences; shifts/rosters/grace/break/overtime rules; exception review and separation of duties; payroll-period reconciliation/locking/export audit; billing/entitlements; tenant isolation; server authorisation; audit and monitoring.

## Build rule
Do not treat prototype screens as proof of implemented security. Recreate useful interaction patterns within the production architecture. Words such as confirmed, verified, trusted and synced must be backed by real server/provider results. Label any demo simulation clearly.