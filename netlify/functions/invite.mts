import { createHash } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'

// Invite-only onboarding endpoint:
//   GET  /api/invite?token=...  or  ?code=123456 -> non-sensitive preview (org name, locked email, role)
//   POST /api/invite  { token } or { code }      -> authenticated atomic single-use acceptance

const SIX_DIGITS = /^\d{6}$/

function hashValue(raw: string): string {
  return createHash('sha256').update(raw.trim()).digest('hex')
}

function getClientIpHash(request: Request): string {
  const fwd = request.headers.get('x-nf-client-connection-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]
    || request.headers.get('x-real-ip')
    || 'unknown'
  return hashValue(`registafy-invite:${fwd.trim()}`)
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ ok: false, error: 'Method not allowed' }, 405)
  }
  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({ ok: false, error: 'Workspace access is not enabled yet.' }, 503)
  }
  const cfgError = getAccessConfigError()
  if (cfgError) return json({ ok: false, ...cfgError }, 503)
  const config = getConfig()!
  const sql = neon(config.databaseUrl)

  try {
    if (request.method === 'GET') {
      const url = new URL(request.url)
      const rawCode = (url.searchParams.get('code') || '').replace(/\D/g, '')
      if (rawCode) {
        if (!SIX_DIGITS.test(rawCode)) {
          return json({ ok: true, valid: false, reason: 'invalid_code' })
        }
        const ipHash = getClientIpHash(request)
        const allowedRows = await sql`select app.check_invite_code_rate_limit(${ipHash}) as ok`
        const allowed = (allowedRows as Array<{ ok: boolean }>)[0]?.ok === true
        if (!allowed) {
          return json({ ok: false, valid: false, reason: 'rate_limited', error: 'Too many attempts. Wait 15 minutes and try again.' }, 429)
        }
        const codeHash = hashValue(rawCode)
        const result = await sql`select app.preview_invite_code(${codeHash}) as r`
        const preview = (result as Array<{ r: Record<string, unknown> }>)[0]?.r ?? { valid: false, reason: 'not_found' }
        await sql`select app.record_invite_code_attempt(${ipHash}, ${preview.valid === true})`.catch(() => undefined)
        return json({ ok: true, ...preview })
      }

      const token = (url.searchParams.get('token') || '').trim()
      if (token.length < 24 || token.length > 256) {
        return json({ ok: true, valid: false, reason: 'invalid' })
      }
      const tokenHash = hashValue(token)
      const result = await sql`select app.preview_invite_token(${tokenHash}) as r`
      const preview = (result as Array<{ r: Record<string, unknown> }>)[0]?.r ?? { valid: false, reason: 'not_found' }
      return json({ ok: true, ...preview })
    }

    let identity: VerifiedIdentity | null
    try {
      identity = await verifyIdentity(request, config)
    } catch {
      return json({ ok: false, error: 'Invalid or expired session' }, 401)
    }
    if (!identity) return json({ ok: false, error: 'Authentication required' }, 401)
    if (!identity.email) return json({ ok: false, error: 'Your account email could not be verified.' }, 400)

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
    }
    let body: { token?: unknown; code?: unknown }
    try { body = await request.json() } catch { return json({ ok: false, error: 'Invalid request body' }, 400) }

    const rawCode = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : ''
    if (rawCode) {
      if (!SIX_DIGITS.test(rawCode)) {
        return json({ ok: false, error: 'Enter a valid 6-digit invite code.' }, 400)
      }
      const ipHash = getClientIpHash(request)
      const allowedRows = await sql`select app.check_invite_code_rate_limit(${ipHash}) as ok`
      const allowed = (allowedRows as Array<{ ok: boolean }>)[0]?.ok === true
      if (!allowed) {
        return json({ ok: false, error: 'Too many attempts. Wait 15 minutes and try again.' }, 429)
      }
      const codeHash = hashValue(rawCode)
      try {
        const result = await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.accept_invite_code(${codeHash}, ${identity.email}) as r`,
        ])
        const accepted = (result[1] as Array<{ r: Record<string, unknown> }>)[0]?.r
        await sql`select app.record_invite_code_attempt(${ipHash}, true)`.catch(() => undefined)
        if (!accepted) return json({ ok: false, error: 'Could not accept invitation.' }, 500)
        return json({ ok: true, ...accepted })
      } catch (err) {
        await sql`select app.record_invite_code_attempt(${ipHash}, false)`.catch(() => undefined)
        throw err
      }
    }

    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (token.length < 24 || token.length > 256) {
      return json({ ok: false, error: 'Invalid invitation link.' }, 400)
    }

    const tokenHash = hashValue(token)
    const result = await sql.transaction([
      sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
      sql`select app.accept_invite_token(${tokenHash}, ${identity.email}) as r`,
    ])
    const accepted = (result[1] as Array<{ r: Record<string, unknown> }>)[0]?.r
    if (!accepted) return json({ ok: false, error: 'Could not accept invitation.' }, 500)
    return json({ ok: true, ...accepted })
  } catch (error) {
    const msg = error instanceof Error ? error.message : ''
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (msg.includes('INVITE_EMAIL_MISMATCH')) {
      return json({ ok: false, error: 'Sign in with the exact email address this invitation was sent to.' }, 403)
    }
    if (msg.includes('INVITE_USED')) {
      return json({ ok: false, error: 'This invitation has already been used.' }, 409)
    }
    if (msg.includes('INVITE_EXPIRED')) {
      return json({ ok: false, error: 'This invitation has expired. Ask your organisation for a new one.' }, 410)
    }
    if (msg.includes('INVITE_REVOKED') || msg.includes('INVITE_NOT_FOUND')) {
      return json({ ok: false, error: 'This invitation is no longer valid.' }, 404)
    }
    if (msg.includes('ORG_UNAVAILABLE')) {
      return json({ ok: false, error: 'This organisation workspace is unavailable.' }, 403)
    }
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Invite database commands are not installed yet. Run the latest migrations.' }, 503)
    }
    return json({ ok: false, error: 'Could not process invitation.' }, 503)
  }
}
