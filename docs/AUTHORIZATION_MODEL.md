# REGISTAFY authentication and authorisation model

## Security boundary

Neon Managed Auth authenticates the person. REGISTAFY's `app.organization_memberships` table is the authoritative source for organisation membership, status and role. A successful login alone never grants tenant access.

The browser must never choose or submit its own role. All membership resolution is performed by a Netlify Function after JWT signature, issuer, audience, expiry and subject verification against the configured Neon JWKS.

## Portal routes

- `/workspace`, `/workspace/login`: organisation entry.
- `/workspace/create`: authenticated organisation onboarding. The server creates the tenant and first owner membership atomically.
- `/employee`, `/employee/login`: employee entry.
- `/app/owner`, `/app/admin`, `/app/hr`, `/app/supervisor`, `/app/audit`, `/employee/home`: protected route shells. Each route rechecks the current token and selected organisation membership on load.

The organisation ID is passed as a route query parameter for selection only. The API confirms that it belongs to the verified subject; it is not trusted as authority.

## Role-to-route mapping

| Membership role | Route | Access class |
|---|---|---|
| owner | `/app/owner` | Organisation ownership and workspace configuration |
| admin | `/app/admin` | Delegated organisation administration |
| hr_manager | `/app/hr` | People and workforce administration |
| supervisor | `/app/supervisor` | Team and shift operations |
| auditor | `/app/audit` | Read-only audit and compliance views |
| employee | `/employee/home` | Own employee self-service |

An employee role cannot enter the organisation workspace portal. Non-employee roles cannot enter the employee portal unless the person has a separate employee membership. Multiple memberships are represented independently and are never merged into a higher role.

## Organisation lifecycle

New organisations start with status `pending`. The initial owner may enter the restricted owner onboarding shell. Other members are not granted dashboard access until the organisation is active. Suspended and closed organisations are denied.

## Role permission baseline

The database RLS policies are the baseline for data access, not merely a UI convention:

- Owner/admin/HR manager: manage employee, site and shift master data.
- Supervisor: read workforce records and manage shift assignments.
- Auditor: read permitted workforce, attendance and audit records; no operational writes.
- Employee: read own employee and attendance records only.
- Membership changes, attendance event creation, attendance reviews and audit writes are server-only operations; no direct browser table writes are granted.

Every future mutation endpoint must declare its required role set and call a shared server-side authorisation guard after identity verification. A route mapping is not a substitute for authorising each API request. Do not add a CRUD endpoint until its permission matrix and cross-tenant tests exist.

## Fail-closed behaviour

- Missing, invalid, expired or unverifiable JWT: 401.
- Missing or suspended/revoked membership: 403.
- Requested organisation not in the user's membership list: 403.
- Role does not match the requested portal/dashboard: 403.
- Pending organisation: owner onboarding shell only.
- Suspended/closed organisation: deny.
- Database or schema unavailable: 503; do not fall back to sample data or local role values.

## Activation checklist

1. Review and apply Neon migrations 002, 003 and 004 as the project migration owner.
2. Create the dedicated non-owner login role `registafy_runtime`.
3. Apply migration 005.
4. Configure Netlify `DATABASE_URL` with the pooled runtime-role connection string.
5. Keep `REGISTAFY_ACCESS_ENABLED=false` until all previous checks pass.
6. Deploy and test membership lookup, owner creation, role mismatch, suspended membership and cross-tenant denial.
7. Enable `REGISTAFY_ACCESS_ENABLED=true` only after the tests pass.

## Known implementation boundary

The portal membership lookup, server-derived route mapping, workspace creation endpoint and protected route shell are implemented in source. The database migrations are not yet applied to Neon, the runtime role has not yet been created, and the access feature flag must remain false. No workforce CRUD, invitations, attendance mutation, or production dashboard modules are enabled. CI builds do not prove runtime database policy correctness.
