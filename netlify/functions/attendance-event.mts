import { createHash } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'
import { getVerifier } from '../lib/evidence.mts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/i
const EVENT_TYPES = ['clock_in', 'clock_out', 'break_start', 'break_end']
const SOURCES = ['web', 'pwa', 'android', 'ios']

const num = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null
const iso = (v: unknown) => {
  if (typeof v !== 'string') return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405)
  if (process.env.REGISTAFY_ATTENDANCE_ENABLED !== 'true') {
    return json({ ok: false, error: 'Attendance service is not activated yet. Set REGISTAFY_ATTENDANCE_ENABLED=true after migrations.' }, 503)
  }
  const cfgError = getAccessConfigError()
  if (cfgError) return json({ ok: false, ...cfgError }, 503)
  const config = getConfig()!

  let identity: VerifiedIdentity | null
  try { identity = await verifyIdentity(request, config) } catch { return json({ ok: false, error: 'Invalid or expired session' }, 401) }
  if (!identity) return json({ ok: false, error: 'Authentication required' }, 401)

  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
  }
  let body: Record<string, unknown>
  try { body = (await request.json()) as Record<string, unknown> } catch { return json({ ok: false, error: 'Invalid request body' }, 400) }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'Invalid request body' }, 400)

  const organizationId = String(body.organizationId ?? '')
  const deviceId = body.deviceId == null ? null : String(body.deviceId)
  const idempotencyKey = String(body.idempotencyKey ?? '')
  const eventType = String(body.eventType ?? '')
  const source = String(body.source ?? '')
  const lat = num(body.latitude, -90, 90), lng = num(body.longitude, -180, 180), acc = num(body.accuracyM, 0, 100000)
  const locAt = iso(body.locationCapturedAt), clientAt = iso(body.clientCapturedAt)
  const offset = num(body.clockOffsetS, -604800, 604800) ?? 0
  const biometricVerificationId = typeof body.biometricVerificationId === 'string' && UUID.test(body.biometricVerificationId)
    ? body.biometricVerificationId
    : null
  const faceCaptureSha256 = typeof body.faceCaptureSha256 === 'string' && SHA256.test(body.faceCaptureSha256.trim())
    ? body.faceCaptureSha256.trim().toLowerCase()
    : null
  const browserToken = typeof body.browserToken === 'string' ? body.browserToken.trim() : ''

  if (!UUID.test(organizationId) || !UUID.test(idempotencyKey) || (deviceId !== null && !UUID.test(deviceId))
      || !EVENT_TYPES.includes(eventType) || !SOURCES.includes(source)) {
    return json({ ok: false, error: 'Check the attendance request fields.' }, 400)
  }

  // External face/liveness/integrity/QR are verified server-side only, never trusted from client flags.
  const evidence = await getVerifier().verify({
    organizationId,
    deviceId,
    faceCaptureSha256,
    tokens: (body.evidence as Record<string, unknown>) ?? {},
  })

  try {
    const sql = neon(config.databaseUrl)

    // Enforce org-level check-in security rules (proof requirement, geofence requirement, shared-browser lock).
    if (eventType === 'clock_in' || eventType === 'clock_out') {
      try {
        const policyRows = await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.get_checkin_policy(${organizationId}::uuid) as r`,
        ])
        const policy = (policyRows[1] as Array<{ r: { proof_policy?: string; require_site_geofence?: boolean; block_shared_browser?: boolean; has_default_site?: boolean } }>)[0]?.r
        if (policy) {
          if (policy.require_site_geofence && !policy.has_default_site) {
            return json({ ok: false, error: 'Your organisation has not set a site boundary yet. Ask your admin to link a Default site in Roster.' }, 400)
          }
          if (policy.proof_policy === 'biometric') {
            if (!biometricVerificationId) {
              return json({ ok: false, error: 'Verify your fingerprint or Face ID before clocking in.' }, 400)
            }
            const validRows = await sql.transaction([
              sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
              sql`select app.check_biometric_verification_valid(${organizationId}::uuid, ${biometricVerificationId}::uuid) as ok`,
            ])
            if (!(validRows[1] as Array<{ ok: boolean }>)[0]?.ok) {
              return json({ ok: false, error: 'Fingerprint or Face ID verification expired. Verify again.' }, 400)
            }
          } else if (policy.proof_policy === 'any') {
            let hasBio = false
            if (biometricVerificationId) {
              const validRows = await sql.transaction([
                sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
                sql`select app.check_biometric_verification_valid(${organizationId}::uuid, ${biometricVerificationId}::uuid) as ok`,
              ])
              hasBio = Boolean((validRows[1] as Array<{ ok: boolean }>)[0]?.ok)
            }
            if (!hasBio && !faceCaptureSha256) {
              return json({ ok: false, error: 'Complete Fingerprint / Face ID verification or capture a live face photo before clocking in.' }, 400)
            }
          }
          if (policy.block_shared_browser && (source === 'web' || source === 'pwa')) {
            if (browserToken.length < 24 || browserToken.length > 256) {
              return json({ ok: false, error: 'Refresh this page so your device can be checked, then try again.' }, 400)
            }
            const browserHash = createHash('sha256').update(`registafy-browser:${browserToken}`).digest('hex')
            const claimRows = await sql.transaction([
              sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
              sql`select app.check_and_claim_browser(${organizationId}::uuid, ${browserHash}) as r`,
            ])
            const claim = (claimRows[1] as Array<{ r: { allowed?: boolean; reason?: string } }>)[0]?.r
            if (claim && claim.allowed === false) {
              return json({
                ok: false,
                error: 'This phone or browser was already used by another employee today. Each worker must clock in from their own device.',
              }, 403)
            }
          }
        }
      } catch (policyErr) {
        const pgCode = typeof policyErr === 'object' && policyErr !== null && 'code' in policyErr ? String(policyErr.code) : ''
        // Only skip when migration 031 isn't installed yet; fail closed on all other errors.
        if (pgCode !== '42883' && pgCode !== '42P01' && pgCode !== '3F000') {
          return json({ ok: false, error: 'Could not verify check-in security rules. Please try again.' }, 503)
        }
      }
    }

    const result = await sql.transaction([
      sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
      sql`select app.record_attendance_event(
            ${organizationId}::uuid, ${deviceId}::uuid, ${eventType}, ${idempotencyKey}::uuid,
            ${lat}::numeric, ${lng}::numeric, ${acc}::numeric, ${locAt}::timestamptz,
            ${evidence.faceOk}, ${evidence.livenessOk}, ${evidence.secondFactor}, ${evidence.integrityOk},
            ${offset}::integer, ${body.offline === true}, ${clientAt}::timestamptz, ${source}) as result`,
    ])
    const out = (result[1] as Array<{ result: Record<string, unknown> }>)[0]?.result
    if (!out) return json({ ok: false, error: 'The attendance request could not be confirmed.' }, 503)

    let biometricVerified = false
    const eventId = typeof out.event_id === 'string' ? out.event_id : null
    if (eventId && (biometricVerificationId || faceCaptureSha256)) {
      try {
        const attach = await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.attach_attendance_evidence(${organizationId}::uuid, ${eventId}::uuid, ${biometricVerificationId}::uuid, ${faceCaptureSha256}, ${evidence.faceProvider}) as ok`,
        ])
        biometricVerified = Boolean((attach[1] as Array<{ ok: boolean }>)[0]?.ok)
      } catch {
        // Older schema without migration 013: still return core attendance result.
      }
    }

    return json({
      ok: true,
      ...out,
      biometric_verified: biometricVerified,
      face_provider: evidence.faceProvider,
    }, out.replayed ? 200 : 201)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code === '42501') return json({ ok: false, error: 'You do not have access to record attendance here.' }, 403)
    if (code === '22023') return json({ ok: false, error: 'Check the attendance request fields.' }, 400)
    if (code === '23505') return json({ ok: false, error: 'This request conflicts with an earlier one.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Attendance database commands are not installed yet.' }, 503)
    }
    return json({ ok: false, error: 'The attendance request could not be completed.' }, 503)
  }
}
