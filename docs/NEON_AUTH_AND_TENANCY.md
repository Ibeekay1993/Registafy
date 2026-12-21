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

## Current boundary

Authentication is not yet enabled in the application. The website now displays a signed-out setup state and does not create a user or organisation. Do not treat the successful database health check as authentication or tenant-isolation verification.
