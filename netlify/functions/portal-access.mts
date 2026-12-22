import { neon } from '@neondatabase/serverless'
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'

type VerifiedIdentity = { subject: string; email: string; emailVerified: boolean }
type OrganizationMembership = {
  organization_id: string
  legal_name: string
  display_name: string
  slug: string
  timezone: string
  organization_status: string
  member_role: 'owner' | 'admin' | 'hr_manager' | 'supervisor' | 'auditor' | 'employee'
}

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff',
      'vary': 'Authorization',
    },
  })

let remoteKeys: ReturnType<typeof createRemoteJWKSet> | null = null

function getConfig() {
  const databaseUrl = process.env.REGISTAFY_RUNTIME_DATABASE_URL
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL
  const authBaseUrl = process.env.NEON_AUTH_BASE_URL
  if (!databaseUrl || !jwksUrl || !authBaseUrl) return null
  try {
    const jwks = new URL(jwksUrl)
    const base = new URL(authBaseUrl)
    if (jwks.protocol !== 'https:' || base.protocol !== 'https:') return null
    return { databaseUrl, jwksUrl: jwks, issuer: base.origin, audience: base.origin }
  } catch { return null }
}

async function verifyIdentity(request: Request, config: NonNullable<ReturnType<typeof getConfig>>): Promise<VerifiedIdentity | null> {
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
  const claims = payload as JWTPayload & { email?: unknown; email_verified?: unknown }
  return {
    subject: payload.sub,
    email: typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '',
    emailVerified: claims.email_verified === true,
  }
}

function isMembership(value: unknown): value is OrganizationMembership {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.organization_id === 'string'
    && typeof item.display_name === 'string'
    && typeof item.slug === 'string'
    && ['owner', 'admin', 'hr_manager', 'supervisor', 'auditor', 'employee'].includes(String(item.member_role))
}

function validSlug(slug: string) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length >= 3 && slug.length <= 48
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405)

  // Fail with an actionable setup state instead of silently presenting an empty portal.
  // The access flag must remain off until the Neon schema and restricted runtime role
  // have been installed and verified by an operator.
  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({
      ok: false,
      code: 'WORKSPACE_PROVISIONING_DISABLED',
      error: 'Workspace creation and organisation access are not enabled yet. Complete and verify the Neon workspace setup before enabling access.',
    }, 503)
  }
  if (!process.env.REGISTAFY_RUNTIME_DATABASE_URL) {
    return json({
      ok: false,
      code: 'RUNTIME_DATABASE_NOT_CONFIGURED',
      error: 'Workspace services are not fully configured: the restricted application database connection is missing.',
    }, 503)
  }
  if (!process.env.NEON_AUTH_JWKS_URL || !process.env.NEON_AUTH_BASE_URL) {
    return json({
      ok: false,
      code: 'AUTH_VERIFICATION_NOT_CONFIGURED',
      error: 'Workspace services are not fully configured: server-side identity verification is missing.',
    }, 503)
  }
  const config = getConfig()
  if (!config) return json({ ok: false, code: 'ACCESS_CONFIGURATION_INVALID', error: 'Workspace access configuration is invalid. Contact the system administrator.' }, 503)

  let identity: VerifiedIdentity | null
  try {
    identity = await verifyIdentity(request, config)
  } catch {
    return json({ ok: false, error: 'Invalid or expired session' }, 401)
  }
  if (!identity) return json({ ok: false, error: 'Authentication required' }, 401)

  try {
    const sql = neon(config.databaseUrl)
    if (request.method === 'GET') {
      const result = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select * from app.list_my_organizations()`,
      ])
      const memberships = (result[1] as OrganizationMembership[]).filter(isMembership)
      const organizationId = new URL(request.url).searchParams.get('organizationId')
      const portal = new URL(request.url).searchParams.get('portal')
      const selected = organizationId ? memberships.find(item => item.organization_id === organizationId) : null
      if (organizationId && !selected) return json({ ok: false, error: 'No active membership exists for this organisation.' }, 403)
      const membershipSet = selected ? [selected] : memberships
      const eligible = membershipSet.filter(item => portal === 'employee'
        ? item.member_role === 'employee'
        : portal === 'workspace'
          ? item.member_role !== 'employee'
          : true)
      const dashboardForRole: Record<OrganizationMembership['member_role'], string> = {
        owner: '/app/owner',
        admin: '/app/admin',
        hr_manager: '/app/hr',
        supervisor: '/app/supervisor',
        auditor: '/app/audit',
        employee: '/employee/home',
      }
      return json({
        ok: true,
        memberships: eligible.map(item => ({ ...item, dashboardPath: dashboardForRole[item.member_role] })),
      })
    }

    if (!identity.email || !identity.emailVerified) {
      return json({ ok: false, error: 'A verified email address is required to create an organisation workspace.' }, 403)
    }

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
    let body: unknown
    try { body = await request.json() } catch { return json({ ok: false, error: 'Invalid request body' }, 400) }
    if (!body || typeof body !== 'object') return json({ ok: false, error: 'Invalid request body' }, 400)
    const input = body as Record<string, unknown>
    const legalName = typeof input.legalName === 'string' ? input.legalName.trim() : ''
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
    const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : ''
    const timezone = typeof input.timezone === 'string' ? input.timezone.trim() : 'Africa/Lagos'
    if (legalName.length < 2 || legalName.length > 200 || displayName.length < 2 || displayName.length > 120 || !validSlug(slug) || timezone.length > 100) {
      return json({ ok: false, error: 'Check the organisation name, workspace address and timezone.' }, 400)
    }

    const result = await sql.transaction([
      sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
      sql`select app.create_organization(${legalName}, ${displayName}, ${slug}, ${identity.email}, ${timezone}) as organization_id`,
    ])
    const created = (result[1] as Array<{ organization_id: string }>)[0]
    if (!created?.organization_id) return json({ ok: false, error: 'Workspace creation could not be confirmed.' }, 500)
    return json({ ok: true, organizationId: created.organization_id, role: 'owner', status: 'pending' }, 201)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code === '23505') return json({ ok: false, error: 'That workspace address is already in use. Choose another.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Organisation services are not activated in the database yet.' }, 503)
    }
    return json({ ok: false, error: 'The organisation access request could not be completed.' }, 503)
  }
}
