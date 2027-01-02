import { createHash } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'
import { getVerifier } from '../lib/evidence.mts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/i
const EVENT_TYPES = ['clock_in', 'clock_out', 'break_start', 'break_end']
const CLIENT_SOURCES = ['web', 'pwa', 'android', 'ios']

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
    return json({ ok: false, error: 'Attendance service is not enabled.' }, 503)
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
  const requestedSource = String(body.source ?? 'web')
  const lat = num(body.latitude, -90, 90)
  const lng = num(body.longitude, -180, 180)
  // Zero accuracy is impossible on real hardware sensors — strictly require > 0.
  const acc = body.accuracyM == null ? null : num(body.accuracyM, 0.1, 100000)
  const locAt = iso(body.locationCapturedAt)
  const clientAt = iso(body.clientCapturedAt)
  const offset = num(body.clockOffsetS, -604800, 604800) ?? 0
  const biometricVerificationId = typeof body.biometricVerificationId === 'string' && UUID.test(body.biometricVerificationId)
    ? body.biometricVerificationId
    : null
  const faceCaptureSha256 = typeof body.faceCaptureSha256 === 'string' && SHA256.test(body.faceCaptureSha256.trim())
    ? body.faceCaptureSha256.trim().toLowerCase()
    : null
  const faceMatchScore = body.faceMatchScore == null ? null : num(body.faceMatchScore, 0, 1)
  const livenessChallenge = typeof body.livenessChallenge === 'string' ? body.livenessChallenge.trim().slice(0, 80) : null
  const verifiedMode = typeof body.verifiedMode === 'string' && ['face', 'passkey', 'both'].includes(body.verifiedMode)
    ? body.verifiedMode
    : null
  const browserToken = typeof body.browserToken === 'string' ? body.browserToken.trim() : ''

  if (!UUID.test(organizationId) || !UUID.test(idempotencyKey) || (deviceId !== null && !UUID.test(deviceId))
      || !EVENT_TYPES.includes(eventType) || !CLIENT_SOURCES.includes(requestedSource)) {
    return json({ ok: false, error: 'Invalid attendance request fields.' }, 400)
  }
  if (body.accuracyM != null && acc === null) {
    return json({ ok: false, error: 'Invalid GPS accuracy value.' }, 400)
  }
  if (locAt && Date.parse(locAt) > Date.now() + 30_000) {
    return json({ ok: false, error: 'Location timestamp is in the future.' }, 400)
  }

  // External face/liveness/integrity/QR are verified server-side only, never trusted from client flags.
  const evidence = await getVerifier().verify({
    organizationId,
    deviceId,
    faceCaptureSha256,
    tokens: (body.evidence as Record<string, unknown>) ?? {},
  })

  // Unattested clients claiming 'android' / 'ios' cannot bypass web channel classification.
  // Native trust requires verified platform integrity evidence from the server verifier.
  const effectiveSource = (requestedSource === 'android' || requestedSource === 'ios')
    ? (evidence.integrityOk ? requestedSource : 'web')
    : requestedSource

  // Browser token hash (only used for non-blocking shared-phone audit observation or opt-in lock).
  const browserHash = (effectiveSource === 'web' || effectiveSource === 'pwa') && browserToken.length >= 24 && browserToken.length <= 256
    ? createHash('sha256').update(`registafy-browser:${browserToken}`).digest('hex')
    : null

  // Client offline flag is never honoured on web/pwa to skip freshness validation.
  const effectiveOffline = (effectiveSource === 'android' || effectiveSource === 'ios') && body.offline === true

  try {
    const sql = neon(config.databaseUrl)

    // Single atomic database transaction: policy check + strict passkey purpose/org check +
    // attendance event + passkey consumption + append-only evidence insert.
    const result = await sql.transaction([
      sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
      sql`select app.record_attendance_with_evidence(
            ${organizationId}::uuid, ${deviceId}::uuid, ${eventType}, ${idempotencyKey}::uuid,
            ${lat}::numeric, ${lng}::numeric, ${acc}::numeric, ${locAt}::timestamptz,
            ${evidence.faceOk}, ${evidence.livenessOk}, ${evidence.secondFactor}, ${evidence.integrityOk},
            ${offset}::integer, ${effectiveOffline}, ${clientAt}::timestamptz, ${effectiveSource},
            ${biometricVerificationId}::uuid, ${faceCaptureSha256}, ${evidence.faceProvider}, ${browserHash},
            ${faceMatchScore}::numeric, ${livenessChallenge}, ${verifiedMode}) as result`,
    ])
    const out = (result[1] as Array<{ result: Record<string, unknown> }>)[0]?.result
    if (!out) return json({ ok: false, error: 'Attendance could not be confirmed.' }, 503)

    return json({
      ok: true,
      ...out,
      face_provider: evidence.faceProvider,
      channel: effectiveSource,
    }, out.replayed ? 200 : 201)
  } catch (error) {
    const msg = error instanceof Error ? error.message : ''
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (msg.includes('SITE_GEOFENCE_REQUIRED')) {
      return json({ ok: false, error: 'No default site geofence configured yet.' }, 400)
    }
    if (msg.includes('BIOMETRIC_PROOF_REQUIRED')) {
      return json({ ok: false, error: 'Verify your device passkey for this action before clocking in or out.' }, 400)
    }
    if (msg.includes('PROOF_REQUIRED')) {
      return json({ ok: false, error: 'Verify your device passkey or capture a photo first.' }, 400)
    }
    if (msg.includes('SHARED_DEVICE_BLOCKED')) {
      return json({
        ok: false,
        code: 'SHARED_DEVICE_BLOCKED',
        error: 'Same device spotted — this phone was already used by another employee today. Each worker must clock in from their own phone.',
      }, 403)
    }
    if (code === '42501') return json({ ok: false, error: 'Not authorised to record attendance here.' }, 403)
    if (code === '22023') return json({ ok: false, error: 'Invalid attendance request fields.' }, 400)
    if (code === '23505') return json({ ok: false, error: 'Duplicate or conflicting request.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Latest attendance migrations are not installed yet.' }, 503)
    }
    return json({ ok: false, error: 'Attendance could not be completed.' }, 503)
  }
}
