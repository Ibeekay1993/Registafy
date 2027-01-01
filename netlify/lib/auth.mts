// Shared helpers for Netlify functions: strict JSON responses and Neon Auth JWT verification.
// Tenant/application queries MUST use REGISTAFY_RUNTIME_DATABASE_URL (non-owner registafy_runtime role).
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'

export type VerifiedIdentity = {
  subject: string
  email: string
  emailVerified: boolean
  name: string
}

export const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff',
      vary: 'Authorization',
    },
  })

let remoteKeys: ReturnType<typeof createRemoteJWKSet> | null = null

export function getConfig() {
  const databaseUrl = process.env.REGISTAFY_RUNTIME_DATABASE_URL
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL
  const authBaseUrl = process.env.NEON_AUTH_BASE_URL
  if (!databaseUrl || !jwksUrl || !authBaseUrl) return null
  try {
    const jwks = new URL(jwksUrl)
    const base = new URL(authBaseUrl)
    if (jwks.protocol !== 'https:' || base.protocol !== 'https:') return null
    return { databaseUrl, jwksUrl: jwks, issuer: base.origin, audience: base.origin }
  } catch {
    return null
  }
}

export function getAccessConfigError(): { code: string; error: string } | null {
  if (!process.env.REGISTAFY_RUNTIME_DATABASE_URL) {
    return {
      code: 'RUNTIME_DATABASE_NOT_CONFIGURED',
      error: 'Database runtime connection (REGISTAFY_RUNTIME_DATABASE_URL) is not configured.',
    }
  }
  if (!process.env.NEON_AUTH_JWKS_URL || !process.env.NEON_AUTH_BASE_URL) {
    return {
      code: 'AUTH_VERIFICATION_NOT_CONFIGURED',
      error: 'Server identity verification (NEON_AUTH_JWKS_URL / NEON_AUTH_BASE_URL) is not configured.',
    }
  }
  if (!getConfig()) {
    return {
      code: 'ACCESS_CONFIGURATION_INVALID',
      error: 'Server access configuration is invalid.',
    }
  }
  return null
}

export async function verifyIdentity(
  request: Request,
  config: NonNullable<ReturnType<typeof getConfig>>,
): Promise<VerifiedIdentity | null> {
  const authorization = request.headers.get('authorization')
  if (!authorization?.toLowerCase().startsWith('bearer ')) return null
  const token = authorization.slice(7).trim()
  if (!token) return null
  remoteKeys ??= createRemoteJWKSet(config.jwksUrl)
  const { payload } = await jwtVerify(token, remoteKeys, {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ['EdDSA'],
  })
  if (typeof payload.sub !== 'string' || !payload.sub) return null
  const claims = payload as JWTPayload & { email?: unknown; email_verified?: unknown; name?: unknown }
  return {
    subject: payload.sub,
    email: typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '',
    emailVerified: claims.email_verified === true,
    name: typeof claims.name === 'string' ? claims.name.trim() : '',
  }
}
