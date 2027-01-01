// Shared helpers for Netlify functions: strict JSON responses and Neon Auth JWT verification.
// Tenant/application queries MUST use REGISTAFY_RUNTIME_DATABASE_URL (non-owner registafy_runtime role).
import { createHash } from 'node:crypto'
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

// Short-lived in-memory cache keyed by SHA-256(token) (never raw tokens) to avoid calling
// Neon Auth /get-session repeatedly on every warm serverless request.
const liveUserCache = new Map<string, { emailVerified: boolean; email: string; expiresAt: number }>()
const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 200

function tokenCacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function getConfig() {
  const databaseUrl = process.env.REGISTAFY_RUNTIME_DATABASE_URL
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL
  const authBaseUrl = process.env.NEON_AUTH_BASE_URL
  if (!databaseUrl || !jwksUrl || !authBaseUrl) return null
  try {
    const jwks = new URL(jwksUrl)
    const base = new URL(authBaseUrl)
    if (jwks.protocol !== 'https:' || base.protocol !== 'https:') return null
    return {
      databaseUrl,
      jwksUrl: jwks,
      authBaseUrl: authBaseUrl.replace(/\/+$/, ''),
      issuer: base.origin,
      audience: base.origin,
    }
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

async function fetchLiveUserVerification(
  authBaseUrl: string,
  token: string,
  expectedSubject: string,
): Promise<{ emailVerified: boolean; email: string } | null> {
  const key = tokenCacheKey(token)
  const now = Date.now()
  const cached = liveUserCache.get(key)
  if (cached && cached.expiresAt > now) {
    return { emailVerified: cached.emailVerified, email: cached.email }
  }
  try {
    const res = await fetch(`${authBaseUrl}/get-session`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store',
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null) as {
      user?: { id?: string; email?: string; emailVerified?: boolean; email_verified?: boolean }
    } | null
    const user = data?.user
    if (!user || user.id !== expectedSubject) return null
    const entry = {
      emailVerified: user.emailVerified === true || user.email_verified === true,
      email: typeof user.email === 'string' ? user.email.trim().toLowerCase() : '',
    }
    if (liveUserCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = liveUserCache.keys().next().value
      if (oldest) liveUserCache.delete(oldest)
    }
    liveUserCache.set(key, { ...entry, expiresAt: now + CACHE_TTL_MS })
    return entry
  } catch {
    return null
  }
}

export async function verifyIdentity(
  request: Request,
  config: NonNullable<ReturnType<typeof getConfig>>,
  opts: { needEmailVerified?: boolean } = {},
): Promise<VerifiedIdentity | null> {
  const authorization = request.headers.get('authorization')
  if (!authorization?.toLowerCase().startsWith('bearer ')) return null
  const token = authorization.slice(7).trim()
  if (!token) return null
  remoteKeys ??= createRemoteJWKSet(config.jwksUrl, { cooldownDuration: 30_000, cacheMaxAge: 600_000 })
  const { payload } = await jwtVerify(token, remoteKeys, {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ['EdDSA'],
  })
  if (typeof payload.sub !== 'string' || !payload.sub) return null
  const claims = payload as JWTPayload & {
    email?: unknown
    email_verified?: unknown
    emailVerified?: unknown
    name?: unknown
  }
  let email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
  let emailVerified = claims.email_verified === true || claims.emailVerified === true

  // Only hit Neon Auth /get-session when caller actually needs authoritative email verification.
  if (opts.needEmailVerified && (!emailVerified || !email)) {
    const live = await fetchLiveUserVerification(config.authBaseUrl, token, payload.sub)
    if (live) {
      if (live.emailVerified) emailVerified = true
      if (!email && live.email) email = live.email
    }
  }

  return {
    subject: payload.sub,
    email,
    emailVerified,
    name: typeof claims.name === 'string' ? claims.name.trim() : '',
  }
}
