import { createRemoteJWKSet, jwtVerify } from 'jose'

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff',
    },
  })

let remoteKeys: ReturnType<typeof createRemoteJWKSet> | null = null

function getVerificationConfig() {
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL
  const authBaseUrl = process.env.NEON_AUTH_BASE_URL
  if (!jwksUrl || !authBaseUrl) return null
  const jwks = new URL(jwksUrl)
  const base = new URL(authBaseUrl)
  if (jwks.protocol !== 'https:' || base.protocol !== 'https:') return null
  return { jwksUrl: jwks, issuer: base.origin, audience: base.origin }
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed' }, 405)

  const authorization = request.headers.get('authorization')
  if (!authorization?.toLowerCase().startsWith('bearer ')) {
    return json({ ok: false, error: 'Authentication required' }, 401)
  }

  const config = getVerificationConfig()
  if (!config) return json({ ok: false, error: 'Authentication verification is not configured' }, 503)

  try {
    remoteKeys ??= createRemoteJWKSet(config.jwksUrl)
    const token = authorization.slice(7).trim()
    if (!token) return json({ ok: false, error: 'Authentication required' }, 401)
    const { payload } = await jwtVerify(token, remoteKeys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ['EdDSA'],
    })
    if (typeof payload.sub !== 'string' || !payload.sub) {
      return json({ ok: false, error: 'Invalid authentication subject' }, 401)
    }
    return json({ ok: true, authenticated: true, subject: payload.sub })
  } catch {
    return json({ ok: false, error: 'Invalid or expired session' }, 401)
  }
}
