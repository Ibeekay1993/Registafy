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
