import { createHash } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json } from '../lib/auth.mts'
import { resolveGoogleMapsLink } from '../lib/maps-link.mts'

// Phone side of the laptop -> phone GPS handoff.
//   GET  /api/location-capture?token=...   -> { valid, organization_name, expires_at }
//   POST /api/location-capture { token, action: 'resolveMapLink', url } -> resolves maps.app.goo.gl
//   POST /api/location-capture { token, latitude, longitude, accuracy, samples }

const hashValue = (raw: string) => createHash('sha256').update(raw.trim()).digest('hex')
const validToken = (t: unknown): t is string => typeof t === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(t.trim())
const num = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ ok: false, error: 'Method not allowed' }, 405)
  }
  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({ ok: false, error: 'Workspace services are not activated yet.' }, 503)
  }
  const cfgError = getAccessConfigError()
  if (cfgError) return json({ ok: false, ...cfgError }, 503)
  const sql = neon(getConfig()!.databaseUrl)

  try {
    if (request.method === 'GET') {
      const token = new URL(request.url).searchParams.get('token') || ''
      if (!validToken(token)) return json({ ok: true, valid: false, reason: 'invalid' })
      const rows = await sql`select app.preview_location_capture(${hashValue(token)}) as r`
      const r = (rows as Array<{ r: Record<string, unknown> }>)[0]?.r ?? { valid: false, reason: 'not_found' }
      return json({ ok: true, ...r })
    }

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
    }
    let body: Record<string, unknown>
    try { body = await request.json() } catch { return json({ ok: false, error: 'Invalid request body' }, 400) }
    if (!validToken(body.token)) return json({ ok: false, error: 'This capture link is not valid.' }, 400)

    if (body.action === 'resolveMapLink') {
      // Verify the capture token is active before making any outbound Google Maps redirect lookup.
      const rows = await sql`select app.preview_location_capture(${hashValue(body.token)}) as r`
      const preview = (rows as Array<{ r: { valid?: boolean } }>)[0]?.r
      if (!preview?.valid) return json({ ok: false, error: 'This capture link has expired.' }, 410)
      const url = typeof body.url === 'string' ? body.url : ''
      const resolved = await resolveGoogleMapsLink(url)
      if (!resolved.ok) return json({ ok: false, error: resolved.error }, resolved.status)
      return json({ ok: true, data: resolved.data })
    }

    const lat = num(body.latitude, -90, 90)
    const lng = num(body.longitude, -180, 180)
    const acc = num(body.accuracy, 0, 5000)
    const samples = typeof body.samples === 'number' && Number.isInteger(body.samples) ? num(body.samples, 1, 500) : null
    if (lat === null || lng === null || acc === null || samples === null) {
      return json({ ok: false, error: 'Location reading was incomplete. Try again.' }, 400)
    }
    await sql`select app.submit_location_capture(${hashValue(body.token)}, ${lat}::numeric, ${lng}::numeric, ${acc}::numeric, ${samples}::integer) as r`
    return json({ ok: true })
  } catch (error) {
    const msg = error instanceof Error ? error.message : ''
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (msg.includes('CAPTURE_EXPIRED')) return json({ ok: false, error: 'This link has expired. Create a new QR code on your computer.' }, 410)
    if (msg.includes('CAPTURE_LIMIT')) return json({ ok: false, error: 'Too many retakes. Create a new QR code on your computer.' }, 429)
    if (msg.includes('CAPTURE_NOT_FOUND')) return json({ ok: false, error: 'This capture link is not valid.' }, 404)
    if (msg.includes('INVALID_COORDINATES')) return json({ ok: false, error: 'Location reading was incomplete. Try again.' }, 400)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Location capture is not installed yet. Run the latest migrations.' }, 503)
    }
    return json({ ok: false, error: 'Could not save the location. Try again.' }, 503)
  }
}
