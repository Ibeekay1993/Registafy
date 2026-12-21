# REGISTAFY authentication and tenant identity

## Chosen direction

Use **Neon Managed Better Auth** for user identity and sessions, with REGISTAFY-owned organisation memberships and role grants in the `app` schema.

This is intentional: Neon Managed Auth provides user identity, sessions and email/password flows. REGISTAFY still owns the workforce-specific roles `owner`, `admin`, `hr_manager`, `supervisor`, `auditor` and `employee`. Do not rely on the Neon Organization plugin for these permissions; its current managed feature set is limited and does not provide REGISTAFY's custom role/permission model.

## Before enabling

- Confirm the selected Neon branch is `production`.
- The project is in AWS US East 2, which is an AWS region supported by Neon Managed Auth.
- Do not enable IP Allow or Private Networking for this setup unless the auth access path is re-evaluated; those settings can block Managed Auth.
- Enable Managed Better Auth for the production branch in the Neon project console.
- Keep the existing database password private. The database connection string and auth signing material must never be placed in frontend code.

## Trusted origins

Add these trusted origins to the production branch's Neon Auth configuration:

- `https://registafy.netlify.app`
- `http://localhost:5173` (local web development)

Add any future custom production domain separately. Use the exact scheme and host, with no trailing slash.

## Netlify environment

After Neon Auth is enabled, copy the Auth URL shown for the production branch.

Add this Netlify variable:

| Key | Value | Scope |
|---|---|---|
| `VITE_NEON_AUTH_URL` | The production branch's Neon Auth URL | Builds |

This URL is public client configuration, not a database password. It is safe to be included in the browser bundle. Never use a `VITE_` prefix for `DATABASE_URL`, a database password, signing secret or privileged key.

The backend will also need the branch's JWKS URL and issuer information to verify bearer tokens independently on every protected API request. These are server-side settings; do not infer or fabricate them from the URL. They will be added after the Auth service is enabled and its exact values are available.

## REGISTAFY role model

Neon Auth proves the identity of a user. It does not by itself prove that the user belongs to an organisation or has permission to access a workforce record.

The application must:
1. Verify the Neon Auth token signature, issuer, audience where configured, expiry and subject on the server.
2. Resolve the verified subject against `app.organization_memberships`.
3. Require an explicit organisation context for every tenant-scoped request.
4. Check the required REGISTAFY role for the requested operation.
5. Set database tenant context only from verified server-side identity and the membership lookup, never from an untrusted request body.
6. Use a non-owner database role so PostgreSQL row-level security is actually enforced.
7. Deny access by default when identity, membership, tenant or permission is missing or ambiguous.

The `app` schema migrations implement the initial membership model and RLS policies. They have not yet been applied to Neon.

## Implemented client and Netlify JWT verification

- The Vite app uses the current `@neon/auth` Better Auth client and reads only the public `VITE_NEON_AUTH_URL` setting.
- The entry screen supports email/password sign-in and sign-out. It intentionally has no public sign-up flow.
- A successful identity session is not treated as organisation access. The app displays a pending membership state until a server-side membership lookup is implemented.
- `GET /api/auth/session` verifies a bearer JWT with `jose`, a remote JWKS and the configured issuer. It returns only the verified subject; it does not read tenant data or grant a role.
- Netlify must be configured with the exact production branch `NEON_AUTH_JWKS_URL` and `NEON_AUTH_BASE_URL` values. These are server-only variables. The endpoint returns 503 until both are configured.
- The current Netlify handler uses the Auth base URL origin as the issuer, consistent with Neon's Managed Auth verification example. Confirm against a real token before production use.

## Email delivery

Neon's shared SMTP is suitable for initial development/testing. Configure a dedicated, branded SMTP provider before production use. Verify signup, email verification, password reset, sign-in, sign-out and session restoration before inviting employees.


## Separate portal entry points

The web application now has distinct route entry points on the current Netlify origin:

- `/workspace` and `/workspace/login`: organisation owner, admin, HR manager, supervisor and auditor sign-in.
- `/workspace/create`: organisation onboarding information page. Creation remains intentionally disabled until the Neon organisation schema, provisioning function and owner-membership transaction are applied and tested.
- `/employee` and `/employee/login`: employee sign-in entry point.

The root route is an access hub linking to the organisation and employee portals. The same Neon identity provider is used by both. A portal URL is a user-experience boundary only; it does not confer a role.

Future custom-domain mapping, once the domain is owned and DNS/Netlify are configured, is intended to be:

- `app.<verified-domain>` → organisation portal entry.
- `employee.<verified-domain>` → employee portal entry.
- `<verified-domain>` → public website/access hub.

The app recognises the `app.` and `employee.` hostnames as portal entry points, but those hostnames are not claimed to be configured or live by this source change. Add each exact HTTPS origin to Neon Auth trusted origins after the domains are provisioned.

## Dashboard authorisation boundary

The current portal screens authenticate with Neon and independently verify the bearer token at `GET /api/auth/session`. They do not yet resolve organisation memberships or roles. After identity verification, the UI explicitly states that access is pending and does not render a protected dashboard.

The required next server-side capability is an access-resolution endpoint that:
1. Verifies the JWT on the server.
2. Queries active memberships using a non-owner runtime database role.
3. Returns only the organisations and roles granted to that subject.
4. Requires explicit organisation selection when there are multiple memberships.
5. Maps the verified role to an allow-listed dashboard route.
6. Denies access if membership is missing, suspended, ambiguous or outside the selected tenant.

Never trust a role, tenant ID or dashboard path supplied by browser storage, query parameters or request JSON. The organisation creation route must remain unavailable until the Neon migrations are reviewed and applied and the owner membership is created atomically by a server-side provisioning operation.

## Current boundary

Neon identity sign-in and token verification are implemented in source. The web app now provides separate organisation and employee portal routes. Organisation provisioning, membership lookup, role resolution, employee activation and protected dashboard access remain unavailable until the Neon schema and least-privilege runtime role are applied and the server-side authorisation services are implemented and tested. The database health check is not evidence of tenant isolation or role authorisation.
