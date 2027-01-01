# Improvement plan (review of the repo against the blueprint)

## What is already strong
- Tenant-safe design: composite foreign keys carry `organization_id`, RLS is on, and the runtime role has **no table access**, only `EXECUTE` on server commands.
- Honest status in the README, feature flags that fail closed, and append-only attendance/audit tables.
- Decisions D-009 to D-016 match the blueprint, including server-side geofencing and pending offline events.

## Added in this change set
| Area | What was added | Where |
|---|---|---|
| Device binding | One active phone per employee, one active employee per phone, single-use challenges, atomic replacement, admin revoke, sign-out release | migration 006 |
| Site policy | Polygon geofences, per-site accuracy limit and location age, risk tier + reason codes on events | migration 007 |
| Review workflow | Reviewer decisions with mandatory reason, no self-review, effective-status view, early-leave requests | migration 007 |
| Tamper evidence | Hash chain on attendance and audit events plus `verify_chain` | migration 008 |
| Attendance command | `app.record_attendance_event`: outside the site is rejected, weak GPS needs QR/NFC and goes to review, face/integrity failures are held or rejected, clock drift flagged, idempotent, no early clock-out without approval | migration 009 |
| API | `attendance-event` function that never accepts face/integrity/QR results from the client; a fail-closed evidence verifier | `netlify/` |
| Role pages | Real pages for all six roles (see audit below), backed by role-checked database commands and one `workspace-api` function | migration 011, `apps/web/src/workspace.tsx` |
| Tests + CI | 56 database checks (isolation, races, rules, tampering, role access) and a Postgres job in CI | `tests/db`, `.github/workflows/ci.yml` |

## Do next, in this order
**Before any real data**
1. Commit `pnpm-lock.yaml` and switch CI to `--frozen-lockfile`. Add `@types/node` and a typecheck for `netlify/` and `apps/employee`.
2. Add abuse limits to the functions (org creation, sign-in-adjacent calls). Challenges are already throttled in the database.
3. Reserve workspace slugs (`admin`, `api`, `app`, `www`, `workspace`, `employee`, `login`, `support`) and add an organisation activation step. Organisations stay `pending` forever today, and the attendance command requires `trial` or `active`.
4. Scope supervisors to a site or team. Today any supervisor can read every employee and event in the organisation.
5. Decide whether a `payroll` role is needed (the blueprint has one).
6. Delete `supabase/migrations/` to remove any chance of applying it by mistake.

**Then build**
7. Employee invitation and activation (create employee, link `auth_user_id`, accept invite). No function creates employees yet.
8. Pick the face/PAD provider (D-009) and replace `failClosedVerifier`. Verify Play Integrity tokens server-side.
9. Rotating site QR tokens (HMAC of a 30-second window per site).
10. Device-bind HTTP endpoints once the provider exists (`request_device_challenge`, `bind_device`).
11. Android app: capture a clock offset using monotonic time (`elapsedRealtime`) so changed phone clocks are detected, and sign offline events with the device key.
12. Port the prototype screens to React in `apps/web` and `apps/employee`, using the design tokens from the blueprint.
13. Reports, payroll period lock and signed exports.

## Rules that must stay true
- Clients send evidence; the database decides.
- Outside the geofence is blocked. A QR code never overrides a clearly-outside location.
- Flags prompt review, not punishment. Every review needs a reason.
- Offline events stay pending until the server validates them.

## Role page audit (all roles)

| Finding | Fix |
|---|---|
| Owner, admin, HR, supervisor, auditor and employee routes all showed the same empty shell | Each role now has its own navigation and pages (table below) |
| Organisations in `trial` status blocked every non-owner role from the dashboard (only `active` was allowed) | Dashboard now allows `active` and `trial` |
| `/app/owner/` with a trailing slash was denied | Path is normalised before the role check |
| Only owners could ever exist: no way to create admin, HR, supervisor or auditor accounts | `invite_member` plus `claim_invitations` (verified email only) |
| No way to create employees or link them to a sign-in | `create_employee` plus claim on first verified sign-in |
| Organisations stayed `pending` forever | Owner can start a trial from Overview |
| `/api/attendance-event` had no route in `netlify.toml` | Added, plus `/api/workspace` |
| No security headers | Added HSTS, frame, referrer and permissions headers |
| Employee PWA (`apps/employee`) is a signed-out shell and is not deployed | Employees now use `/employee/home` in the web app. Keep the PWA for the native/offline work |

| Role | Pages |
|---|---|
| Owner | Overview (start trial), People and roles, Sites, Roster, Review queue, Attendance, Early leave, Audit log |
| Administrator | Same as owner, but cannot create other administrators |
| HR manager | Overview, People, Sites, Roster, Review queue, Attendance, Early leave |
| Supervisor | Overview, Review queue, Roster (assign shifts), Attendance, Early leave |
| Auditor | Overview, Attendance, Audit log with hash-chain status (read-only) |
| Employee | Today (clock in/out), History, Early leave requests |

Still open: supervisors see the whole organisation (no site/team scope yet), browser clock-ins always go to review until a verified channel exists, and the PWA has no offline queue.
