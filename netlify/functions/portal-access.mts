import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'

type OrganizationMembership = {
  organization_id: string
  legal_name: string
  display_name: string
  slug: string
  timezone: string
  organization_status: string
  member_role: 'owner' | 'admin' | 'hr_manager' | 'supervisor' | 'auditor' | 'employee'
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

  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({
      ok: false,
      code: 'WORKSPACE_PROVISIONING_DISABLED',
      error: 'Workspace access is disabled until REGISTAFY_ACCESS_ENABLED=true is set after verifying Neon migrations.',
    }, 503)
  }
  const cfgError = getAccessConfigError()
  if (cfgError) return json({ ok: false, ...cfgError }, 503)
  const config = getConfig()!

  let identity: VerifiedIdentity | null
  try {
    identity = await verifyIdentity(request, config, { needEmailVerified: true })
  } catch {
    return json({ ok: false, error: 'Invalid or expired session' }, 401)
  }
  if (!identity) return json({ ok: false, error: 'Authentication required' }, 401)

  try {
    const sql = neon(config.databaseUrl)
    if (request.method === 'GET') {
      let claimed = 0
      let pendingUnverifiedInvitations = 0
      if (identity.emailVerified && identity.email) {
        try {
          const claimRes = await sql.transaction([
            sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
            sql`select app.claim_invitations(${identity.email}) as n`,
          ])
          claimed = Number((claimRes[1] as Array<{ n: number }>)[0]?.n ?? 0)
        } catch {
          // Invitations migration not installed yet; continue cleanly.
        }
      } else if (identity.email) {
        try {
          const pendingRes = await sql.transaction([
            sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
            sql`select app.pending_invitation_count(${identity.email}) as n`,
          ])
          pendingUnverifiedInvitations = Number((pendingRes[1] as Array<{ n: number }>)[0]?.n ?? 0)
        } catch {
          // Optional helper not installed yet.
        }
      }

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
        subject: identity.subject,
        emailVerified: identity.emailVerified,
        claimed,
        pendingUnverifiedInvitations,
        memberships: eligible.map(item => ({ ...item, dashboardPath: dashboardForRole[item.member_role] })),
      })
    }

    if (!identity.email || !identity.emailVerified) {
      return json({ ok: false, code: 'EMAIL_NOT_VERIFIED', error: 'Verify your email address before creating a workspace.' }, 403)
    }

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
    }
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
    const msg = error instanceof Error ? error.message : ''
    if (msg.includes('RESERVED_SLUG')) return json({ ok: false, error: 'That workspace address is reserved. Choose another.' }, 409)
    if (code === '23505') return json({ ok: false, error: 'That workspace address is already taken. Choose another.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Organisation tables are not installed yet. Run the Neon setup SQL scripts.' }, 503)
    }
    return json({ ok: false, error: 'The organisation access request could not be completed.' }, 503)
  }
}
