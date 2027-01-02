import { createHash, randomBytes, randomInt } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'

// One narrow endpoint for every role page. The browser names an ACTION from a fixed list; the
// database command behind it checks the caller's role. The browser never sends a role or a user id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
type P = Record<string, unknown>
const text = (v: unknown, min: number, max: number) => {
  if (typeof v !== 'string') throw new Error('bad')
  const t = v.trim()
  if (t.length < min || t.length > max) throw new Error('bad')
  return t
}
const optText = (v: unknown, max: number) => (v == null || v === '' ? null : text(v, 1, max))
const uuid = (v: unknown) => { if (typeof v !== 'string' || !UUID.test(v)) throw new Error('bad'); return v }
const date = (v: unknown) => { if (typeof v !== 'string' || !DATE.test(v)) throw new Error('bad'); return v }
const time = (v: unknown) => { if (typeof v !== 'string' || !TIME.test(v)) throw new Error('bad'); return v }
const int = (v: unknown, min: number, max: number) => { if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error('bad'); return v }
const dec = (v: unknown, min: number, max: number) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error('bad'); return v }
const email = (v: unknown) => { const t = text(v, 5, 200).toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t)) throw new Error('bad'); return t }

function generateInviteToken() {
  const raw = randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  const hash = createHash('sha256').update(raw).digest('hex')
  return { raw, hash }
}

function generateInviteCode() {
  const raw = String(randomInt(100000, 1000000))
  const hash = createHash('sha256').update(raw).digest('hex')
  return { raw, hash }
}

async function attachUniqueInviteCode(sql: Sql, subject: string, orgId: string, inviteId: string | undefined): Promise<string | null> {
  if (!inviteId) return null
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = generateInviteCode()
    try {
      await sql.transaction([
        sql`select set_config('app.auth_user_id', ${subject}, true)`,
        sql`select app.attach_invite_code(${orgId}::uuid, ${inviteId}::uuid, ${code.hash})`,
      ])
      return code.raw
    } catch (err) {
      const pgCode = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
      if (pgCode === '23505') continue
      return null
    }
  }
  return null
}

function resolveCanonicalOrigin(request: Request): string {
  const reqUrl = new URL(request.url)
  const candidates = [
    process.env.REGISTAFY_APP_URL?.trim(),
    process.env.URL?.trim(),
    reqUrl.origin,
  ]
  for (const raw of candidates) {
    if (!raw) continue
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
        return parsed.origin
      }
    } catch { /* try next candidate */ }
  }
  return reqUrl.origin
}

function buildInviteUrl(request: Request, rawToken: string): string {
  return `${resolveCanonicalOrigin(request)}/accept-invite?token=${encodeURIComponent(rawToken)}`
}

function buildJoinUrl(request: Request): string {
  return `${resolveCanonicalOrigin(request)}/join`
}

async function getInviteEmailContext(sql: Sql, tokenHash: string): Promise<{ orgName?: string; firstName?: string; lastName?: string }> {
  try {
    const rows = await sql`select app.preview_invite_token(${tokenHash}) as r`
    const meta = (rows as Array<{ r: { organization_name?: string; first_name?: string; last_name?: string } }>)[0]?.r
    return {
      orgName: meta?.organization_name?.trim() || undefined,
      firstName: meta?.first_name?.trim() || undefined,
      lastName: meta?.last_name?.trim() || undefined,
    }
  } catch {
    return {}
  }
}

// Optional automatic email delivery when BREVO_API_KEY or RESEND_API_KEY is configured in Netlify.
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch))
}

async function trySendInviteEmail(input: {
  to: string
  name?: string
  orgName?: string
  role: string
  inviteUrl: string
  joinUrl?: string
  inviteCode?: string | null
  origin?: string
}): Promise<boolean> {
  const fromEmail = process.env.REGISTAFY_MAIL_FROM?.trim() || ''
  const orgLabel = input.orgName?.trim() || 'Registafy'
  const roleLabel = input.role.replace(/_/g, ' ')
  const roleTitle = roleLabel.charAt(0).toUpperCase() + roleLabel.slice(1)
  const firstName = input.name?.trim().split(/\s+/)[0] || ''
  const greeting = firstName ? `Hi ${firstName},` : 'Hello,'
  const subject = input.orgName ? `You're invited to join ${orgLabel} on Registafy` : 'Your Registafy invitation'
  const appOrigin = (input.origin || '').replace(/\/+$/, '')
  const logoUrl = appOrigin ? `${appOrigin}/icon-192.png` : ''
  const textBody = `${greeting}\n\n${orgLabel} has invited you to join their workspace on Registafy as ${roleTitle}.\n\nClick the link below to accept your invitation and create your password:\n${input.inviteUrl}\n\nThis invitation is locked to ${input.to}, can be used once, and expires in 7 days.`

  const htmlBody = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;color:#0f172a;-webkit-font-smoothing:antialiased">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f4f6f9;padding:32px 16px">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden">
          <tr>
            <td style="padding:22px 32px;border-bottom:1px solid #eef2f6">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td valign="middle" width="36">
                    ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" width="28" height="28" alt="Registafy" style="display:block;border-radius:7px;border:0">` : ''}
                  </td>
                  <td valign="middle" style="font-size:17px;font-weight:700;letter-spacing:-0.02em;color:#0f172a">Registafy</td>
                  <td valign="middle" align="right">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#eff6ff;color:#1d4ed8;font-size:11px;font-weight:600">Invitation</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 0">
              <h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;font-weight:700;letter-spacing:-0.02em;color:#0f172a">You&rsquo;re invited to join ${escapeHtml(orgLabel)}</h1>
              <p style="margin:0 0 10px;font-size:15px;line-height:1.55;color:#334155">${escapeHtml(greeting)}</p>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:#334155"><strong>${escapeHtml(orgLabel)}</strong> added you as <strong>${escapeHtml(roleTitle)}</strong> on Registafy. Click below to create your password and activate your account.</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td align="center" style="border-radius:8px;background:#2563eb">
                    <a href="${escapeHtml(input.inviteUrl)}" style="display:block;padding:13px 24px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">Accept invitation &rarr;</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 32px 26px">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid #eef2f6">
                <tr>
                  <td style="padding-top:16px;font-size:12px;line-height:1.5;color:#64748b">
                    Locked to <strong style="color:#334155">${escapeHtml(input.to)}</strong> &middot; Single-use &middot; Expires in 7 days
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px">
          <tr>
            <td align="center" style="padding:18px 20px 0;font-size:12px;line-height:1.5;color:#94a3b8">
              Button not working? Copy this link into your browser:<br>
              <a href="${escapeHtml(input.inviteUrl)}" style="color:#64748b;word-break:break-all">${escapeHtml(input.inviteUrl)}</a>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:10px 20px 0;font-size:12px;color:#94a3b8">
              Didn&rsquo;t expect this invitation? You can safely ignore this email.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
  const brevoKey = process.env.BREVO_API_KEY?.trim()
  if (brevoKey && fromEmail) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': brevoKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: 'Registafy', email: fromEmail },
          to: [{ email: input.to, ...(input.name ? { name: input.name } : {}) }],
          subject,
          textContent: textBody,
          htmlContent: htmlBody,
        }),
      })
      return res.ok
    } catch { return false }
  }
  // Prefer standard RESEND_API_KEY; fall back to existing Netlify secret alias registafy_key if set.
  const resendKey = process.env.RESEND_API_KEY?.trim() || process.env.registafy_key?.trim()
  if (resendKey && fromEmail) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `Registafy <${fromEmail}>`, to: [input.to], subject, text: textBody, html: htmlBody }),
      })
      return res.ok
    } catch { return false }
  }
  return false
}

type Sql = ReturnType<typeof neon>
const ACTIONS: Record<string, (sql: Sql, org: string, p: P) => ReturnType<Sql>> = {
  overview: (sql, o) => sql`select app.org_overview(${o}::uuid) as r`,
  startTrial: (sql, o) => sql`select app.start_trial(${o}::uuid) as r`,
  activateOrganization: (sql, o) => sql`select app.activate_organization(${o}::uuid) as r`,
  members: (sql, o) => sql`select app.list_members(${o}::uuid) as r`,
  revokeInvitation: (sql, o, p) => sql`select app.revoke_invitation(${o}::uuid, ${uuid(p.invitationId)}::uuid) as r`,
  markInviteSent: (sql, o, p) => sql`select app.mark_invite_sent(${o}::uuid, ${text(p.kind, 6, 10)}, ${uuid(p.targetId)}::uuid, ${text(p.via, 4, 10)}) as r`,
  employees: (sql, o) => sql`select app.list_employees(${o}::uuid) as r`,
  updateEmployeeStatus: (sql, o, p) => sql`select app.update_employee_status(${o}::uuid, ${uuid(p.employeeId)}::uuid, ${text(p.status, 3, 20)}, ${optText(p.reason, 500)}) as r`,
  devices: (sql, o) => sql`select app.list_devices(${o}::uuid) as r`,
  revokeDevice: (sql, o, p) => sql`select app.revoke_device(${o}::uuid, ${uuid(p.deviceId)}::uuid, ${text(p.reason, 3, 500)}) as r`,
  sites: (sql, o) => sql`select app.list_sites(${o}::uuid) as r`,
  createSite: (sql, o, p) => sql`select app.create_site(${o}::uuid, ${text(p.name, 2, 120)}, ${optText(p.address, 200)}, ${dec(p.latitude, -90, 90)}::numeric, ${dec(p.longitude, -180, 180)}::numeric, ${int(p.radius, 25, 5000)}, ${int(p.accuracyLimit ?? 50, 5, 500)}) as r`,
  toggleSiteStatus: (sql, o, p) => sql`select app.toggle_site_status(${o}::uuid, ${uuid(p.siteId)}::uuid, ${text(p.status, 6, 10)}) as r`,
  shifts: (sql, o) => sql`select app.list_shifts(${o}::uuid) as r`,
  defaultSchedule: (sql, o) => sql`select app.get_default_schedule(${o}::uuid) as r`,
  checkinPolicy: (sql, o) => sql`select app.get_checkin_policy(${o}::uuid) as r`,
  saveCheckinPolicy: (sql, o, p) => {
    const proof = typeof p.proofPolicy === 'string' && ['off', 'any', 'biometric'].includes(p.proofPolicy) ? p.proofPolicy : 'any'
    return sql`select app.save_checkin_policy(${o}::uuid, ${proof}, ${p.requireSiteGeofence === true}, ${p.blockSharedBrowser !== false}) as r`
  },
  saveDefaultSchedule: (sql, o, p) => {
    const days = Array.isArray(p.workDays) ? p.workDays.map(d => int(d, 1, 7)) : [1, 2, 3, 4, 5]
    const siteId = p.siteId ? uuid(p.siteId) : null
    return sql`select app.save_default_schedule(${o}::uuid, ${p.enabled !== false}, ${text(p.name ?? 'Standard hours', 2, 80)}, ${siteId}::uuid, ${time(p.start)}::time, ${time(p.end)}::time, ${days}::integer[], ${int(p.grace ?? 10, 0, 240)}) as r`
  },
  createShift: (sql, o, p) => sql`select app.create_shift(${o}::uuid, ${text(p.name, 2, 80)}, ${time(p.start)}::time, ${time(p.end)}::time, ${int(p.grace ?? 10, 0, 240)}) as r`,
  assignShift: (sql, o, p) => sql`select app.assign_shift(${o}::uuid, ${uuid(p.employeeId)}::uuid, ${uuid(p.siteId)}::uuid, ${uuid(p.shiftId)}::uuid, ${date(p.date)}::date) as r`,
  generateRoster: (sql, o, p) => {
    const empIds = Array.isArray(p.employeeIds) ? p.employeeIds.map(x => uuid(x)) : []
    const shiftIds = Array.isArray(p.shiftIds) ? p.shiftIds.map(x => uuid(x)) : []
    if (empIds.length === 0 || shiftIds.length === 0) throw new Error('bad')
    const workDays = Array.isArray(p.workDays) ? p.workDays.map(d => int(d, 1, 7)) : [1, 2, 3, 4, 5]
    return sql`select app.generate_rotating_roster(${o}::uuid, ${empIds}::uuid[], ${uuid(p.siteId)}::uuid, ${shiftIds}::uuid[], ${date(p.startDate)}::date, ${int(p.weeks ?? 4, 1, 12)}, ${workDays}::integer[], ${p.stagger !== false}) as r`
  },
  assignments: (sql, o, p) => sql`select app.list_assignments(${o}::uuid, ${date(p.from)}::date, ${int(p.days ?? 7, 1, 31)}) as r`,
  attendance: (sql, o, p) => sql`select app.list_attendance(${o}::uuid, ${int(p.limit ?? 50, 1, 200)}, ${p.onlyReview === true}) as r`,
  latenessReport: (sql, o, p) => {
    const period = typeof p.period === 'string' && ['daily', 'monthly', 'quarterly', 'custom'].includes(p.period) ? p.period : 'daily'
    const fromDate = typeof p.from === 'string' && DATE.test(p.from) ? p.from : null
    const toDate = typeof p.to === 'string' && DATE.test(p.to) ? p.to : null
    return sql`select app.lateness_report(${o}::uuid, ${period}, ${fromDate}::date, ${toDate}::date) as r`
  },
  reviewEvent: (sql, o, p) => sql`select app.review_attendance_event(${o}::uuid, ${uuid(p.eventId)}::uuid, ${text(p.decision, 3, 30)}, ${text(p.reason, 3, 1000)}) as r`,
  earlyLeave: (sql, o) => sql`select app.list_early_leave(${o}::uuid) as r`,
  requestEarlyLeave: (sql, o, p) => sql`select app.request_early_leave(${o}::uuid, ${date(p.workDate)}::date, ${text(p.reason, 3, 500)}) as r`,
  decideEarlyLeave: (sql, o, p) => sql`select app.decide_early_leave(${o}::uuid, ${uuid(p.requestId)}::uuid, ${p.approve === true}, ${text(p.reason, 3, 500)}) as r`,
  audit: (sql, o, p) => sql`select app.list_audit(${o}::uuid, ${int(p.limit ?? 50, 1, 200)}) as r`,
  myToday: (sql, o) => sql`select app.my_today(${o}::uuid) as r`,
  myUpcoming: (sql, o) => sql`select app.my_upcoming_shifts(${o}::uuid, 14) as r`,
  myAttendance: (sql, o) => sql`select app.my_attendance(${o}::uuid, 30) as r`,
  myFaceProfile: (sql, o) => sql`select app.get_my_face_profile(${o}::uuid) as r`,
  saveMyFacePhoto: (sql, o, p) => {
    const dataUrl = typeof p.dataUrl === 'string' ? p.dataUrl.trim() : ''
    const sha256 = typeof p.sha256 === 'string' ? p.sha256.trim().toLowerCase() : ''
    if (!dataUrl.startsWith('data:image/jpeg;base64,') || dataUrl.length < 200 || dataUrl.length > 80000) throw new Error('bad')
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('bad')
    if (p.consent !== true) throw new Error('bad')
    return sql`select app.save_my_face_photo(${o}::uuid, ${dataUrl}, ${sha256}, true) as r`
  },
  deleteMyFacePhoto: (sql, o) => sql`select app.delete_my_face_photo(${o}::uuid) as r`,
  employeeFaceStatus: (sql, o) => sql`select app.list_employee_face_status(${o}::uuid) as r`,
  employeeFacePhoto: (sql, o, p) => sql`select app.get_employee_face_photo(${o}::uuid, ${uuid(p.employeeId)}::uuid) as r`,
  getLocationCapture: (sql, o, p) => sql`select app.get_location_capture(${o}::uuid, ${uuid(p.captureId)}::uuid) as r`,
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405)
  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({ ok: false, error: 'Workspace services are not activated yet.' }, 503)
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
  let body: { organizationId?: unknown; action?: unknown; params?: unknown }
  try { body = await request.json() } catch { return json({ ok: false, error: 'Invalid request body' }, 400) }
  const action = typeof body.action === 'string' ? body.action : ''
  const organizationId = typeof body.organizationId === 'string' ? body.organizationId : ''
  if (!UUID.test(organizationId)) return json({ ok: false, error: 'Unknown request.' }, 400)
  const params = (body.params && typeof body.params === 'object' ? body.params : {}) as P

  try {
    const sql = neon(config.databaseUrl)

    // Laptop -> phone GPS handoff: returns a 15-minute capture URL (only SHA-256 of the token is stored).
    if (action === 'createLocationCapture') {
      const raw = randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
      const hash = createHash('sha256').update(raw).digest('hex')
      const created = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.create_location_capture(${organizationId}::uuid, ${hash}) as r`,
      ])
      const meta = (created[1] as Array<{ r: { id?: string; expires_at?: string } }>)[0]?.r
      if (!meta?.id) return json({ ok: false, error: 'Could not start phone capture.' }, 500)
      return json({
        ok: true,
        data: {
          id: meta.id,
          expiresAt: meta.expires_at ?? null,
          captureUrl: `${resolveCanonicalOrigin(request)}/capture-location?token=${encodeURIComponent(raw)}`,
        },
      })
    }

    // Special action: SSRF-safe resolver for Google Maps share short-links (e.g. https://maps.app.goo.gl/...).
    if (action === 'resolveMapLink') {
      const raw = typeof params.url === 'string' ? params.url.trim() : ''
      if (raw.length < 10 || raw.length > 2048) {
        return json({ ok: false, error: 'Paste a valid Google Maps link.' }, 400)
      }
      const isAllowedMapsHost = (host: string, pathname: string): boolean => {
        const h = host.toLowerCase()
        if (h === 'maps.app.goo.gl') return true
        if (h === 'goo.gl') return pathname.startsWith('/maps')
        if (h === 'maps.google.com' || h === 'maps.google.com.ng') return true
        if (h === 'google.com' || h === 'www.google.com' || h === 'google.com.ng' || h === 'www.google.com.ng') {
          return pathname.startsWith('/maps') || pathname === '/maps'
        }
        return false
      }
      const parseMapsUrlCoords = (u: string): { lat: number; lng: number } | null => {
        let decoded = u
        try { decoded = decodeURIComponent(u) } catch { /* keep raw */ }
        const ok = (lat: number, lng: number) =>
          Number.isFinite(lat) && Number.isFinite(lng) &&
          Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
          !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
        // 1. Exact pin marker (!3dLAT!4dLNG)
        const pin3d = decoded.match(/!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/)
        if (pin3d) {
          const lat = Number(pin3d[1]), lng = Number(pin3d[2])
          if (ok(lat, lng)) return { lat, lng }
        }
        // 2. Explicit query/center/ll/destination/markers parameter
        const qp = decoded.match(/[?&](?:q|query|ll|center|destination|markers)=(?:loc:|color:[a-z]+\|)?(-?\d{1,2}\.\d{3,})[,\s+|]+(-?\d{1,3}\.\d{3,})/)
        if (qp) {
          const lat = Number(qp[1]), lng = Number(qp[2])
          if (ok(lat, lng)) return { lat, lng }
        }
        // 3. /maps/search/lat,lng or /maps/place/lat,lng
        const pathCoord = decoded.match(/\/maps\/(?:search|place)\/(-?\d{1,2}\.\d{3,})[,\s+|]+(-?\d{1,3}\.\d{3,})/)
        if (pathCoord) {
          const lat = Number(pathCoord[1]), lng = Number(pathCoord[2])
          if (ok(lat, lng)) return { lat, lng }
        }
        // 4. Viewport @lat,lng
        const at = decoded.match(/@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/)
        if (at) {
          const lat = Number(at[1]), lng = Number(at[2])
          if (ok(lat, lng)) return { lat, lng }
        }
        return null
      }
      const extractPlusCode = (u: string): string | null => {
        let decoded = u
        try { decoded = decodeURIComponent(u) } catch { /* keep raw */ }
        const m = decoded.match(/\b([23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,5})\b/i)
        return m ? m[1].toUpperCase() : null
      }

      let current: URL
      try { current = new URL(raw) } catch { return json({ ok: false, error: 'Invalid link format.' }, 400) }
      if (current.protocol !== 'https:' || current.username || current.password || current.port || !isAllowedMapsHost(current.hostname, current.pathname)) {
        return json({ ok: false, error: 'Only Google Maps links (maps.app.goo.gl or google.com/maps) are supported.' }, 400)
      }

      // Verify caller belongs to this organization before making an outbound Google Maps lookup.
      await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.org_overview(${organizationId}::uuid) as r`,
      ])

      const quick = parseMapsUrlCoords(current.href)
      if (quick) {
        return json({ ok: true, data: { ...quick, url: current.href, plusCode: extractPlusCode(current.href) } })
      }

      try {
        let hops = 0
        while (hops < 5) {
          hops += 1
          const res = await fetch(current.href, {
            method: 'GET',
            redirect: 'manual',
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; Registafy/1.0)',
              'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            },
            signal: AbortSignal.timeout(6000),
          })
          const loc = res.headers.get('location')
          if (loc && res.status >= 300 && res.status < 400) {
            const next = new URL(loc, current.href)
            if (next.protocol !== 'https:' || next.username || next.password || next.port || !isAllowedMapsHost(next.hostname, next.pathname)) {
              return json({ ok: false, error: 'That link redirected outside Google Maps.' }, 400)
            }
            const found = parseMapsUrlCoords(next.href)
            if (found) {
              return json({ ok: true, data: { ...found, url: next.href, plusCode: extractPlusCode(next.href) } })
            }
            current = next
            continue
          }
          // Reached final Google Maps page without coords in URL — check small HTML slice (og:image center=, staticmap, etc.).
          const reader = res.body?.getReader()
          let html = ''
          if (reader) {
            const decoder = new TextDecoder()
            while (html.length < 180_000) {
              const { value, done } = await reader.read()
              if (done) break
              html += decoder.decode(value, { stream: true })
            }
            await reader.cancel().catch(() => undefined)
          }
          const ogCenter = html.match(/center=(-?\d{1,2}\.\d{3,})(?:%2C|,)(-?\d{1,3}\.\d{3,})/)
            || html.match(/!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/)
            || html.match(/\[null,null,(-?\d{1,2}\.\d{4,}),(-?\d{1,3}\.\d{4,})\]/)
          if (ogCenter) {
            const lat = Number(ogCenter[1]), lng = Number(ogCenter[2])
            if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
              return json({ ok: true, data: { lat, lng, url: current.href, plusCode: extractPlusCode(current.href) || extractPlusCode(html) } })
            }
          }
          const code = extractPlusCode(current.href) || extractPlusCode(html)
          if (code) {
            return json({ ok: true, data: { lat: null, lng: null, url: current.href, plusCode: code } })
          }
          break
        }
        return json({ ok: false, error: 'Could not find coordinates inside that Google Maps link. Try copying the Plus Code or lat, lng.' }, 422)
      } catch {
        return json({ ok: false, error: 'Could not open that Google Maps link right now. Please try again.' }, 502)
      }
    }

    // Special actions that also return a one-time hashed invite link.
    if (action === 'createEmployee') {
      let parsed: { number: string; first: string; last: string; email: string; phone: string | null; department: string | null; title: string | null }
      try {
        parsed = {
          number: text(params.number, 1, 40),
          first: text(params.first, 1, 80),
          last: text(params.last, 1, 80),
          email: email(params.email),
          phone: optText(params.phone, 30),
          department: optText(params.department, 80),
          title: optText(params.title, 80),
        }
      } catch {
        return json({ ok: false, error: 'Check the details you entered.' }, 400)
      }
      const created = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.create_employee(${organizationId}::uuid, ${parsed.number}, ${parsed.first}, ${parsed.last}, ${parsed.email}, ${parsed.phone}, ${parsed.department}, ${parsed.title}) as id`,
      ])
      const employeeId = (created[1] as Array<{ id: string }>)[0]?.id
      if (!employeeId) return json({ ok: false, error: 'Could not add employee.' }, 500)

      const tok = generateInviteToken()
      try {
        const issued = await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.issue_invite_token(${organizationId}::uuid, 'employee', ${employeeId}::uuid, ${tok.hash}, 7) as r`,
        ])
        const meta = (issued[1] as Array<{ r: { invite_id?: string; expires_at?: string } }>)[0]?.r
        const inviteCode = await attachUniqueInviteCode(sql, identity.subject, organizationId, meta?.invite_id)
        const inviteUrl = buildInviteUrl(request, tok.raw)
        const joinUrl = buildJoinUrl(request)
        const ctxMeta = await getInviteEmailContext(sql, tok.hash)
        const emailSent = await trySendInviteEmail({
          to: parsed.email,
          name: `${parsed.first} ${parsed.last}`,
          orgName: ctxMeta.orgName,
          role: 'employee',
          inviteUrl,
          joinUrl,
          inviteCode,
          origin: resolveCanonicalOrigin(request),
        })
        if (emailSent) {
          await sql.transaction([
            sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
            sql`select app.mark_invite_sent(${organizationId}::uuid, 'employee', ${employeeId}::uuid, 'email')`,
          ]).catch(() => undefined)
        }
        return json({
          ok: true,
          data: {
            id: employeeId,
            email: parsed.email,
            name: `${parsed.first} ${parsed.last}`,
            inviteUrl,
            joinUrl,
            inviteCode,
            emailSent,
            expiresAt: meta?.expires_at ?? null,
          },
        })
      } catch {
        return json({ ok: true, data: { id: employeeId, email: parsed.email, inviteUrl: null } })
      }
    }

    if (action === 'inviteMember') {
      let parsed: { email: string; role: string }
      try {
        parsed = { email: email(params.email), role: text(params.role, 3, 20) }
      } catch {
        return json({ ok: false, error: 'Check the details you entered.' }, 400)
      }
      const created = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.invite_member(${organizationId}::uuid, ${parsed.email}, ${parsed.role}) as id`,
      ])
      const invitationId = (created[1] as Array<{ id: string }>)[0]?.id
      if (!invitationId) return json({ ok: false, error: 'Could not create invitation.' }, 500)

      const tok = generateInviteToken()
      try {
        const issued = await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.issue_invite_token(${organizationId}::uuid, 'member', ${invitationId}::uuid, ${tok.hash}, 7) as r`,
        ])
        const meta = (issued[1] as Array<{ r: { invite_id?: string; expires_at?: string } }>)[0]?.r
        const inviteCode = await attachUniqueInviteCode(sql, identity.subject, organizationId, meta?.invite_id)
        const inviteUrl = buildInviteUrl(request, tok.raw)
        const joinUrl = buildJoinUrl(request)
        const ctxMeta = await getInviteEmailContext(sql, tok.hash)
        const emailSent = await trySendInviteEmail({
          to: parsed.email,
          orgName: ctxMeta.orgName,
          role: parsed.role,
          inviteUrl,
          joinUrl,
          inviteCode,
          origin: resolveCanonicalOrigin(request),
        })
        if (emailSent) {
          await sql.transaction([
            sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
            sql`select app.mark_invite_sent(${organizationId}::uuid, 'member', ${invitationId}::uuid, 'email')`,
          ]).catch(() => undefined)
        }
        return json({
          ok: true,
          data: {
            id: invitationId,
            email: parsed.email,
            role: parsed.role,
            inviteUrl,
            joinUrl,
            inviteCode,
            emailSent,
            expiresAt: meta?.expires_at ?? null,
          },
        })
      } catch {
        return json({ ok: true, data: { id: invitationId, email: parsed.email, role: parsed.role, inviteUrl: null } })
      }
    }

    if (action === 'regenerateInvite') {
      let kind: string
      let targetId: string
      try {
        kind = text(params.kind, 6, 10)
        if (kind !== 'employee' && kind !== 'member') throw new Error('bad')
        targetId = uuid(params.targetId)
      } catch {
        return json({ ok: false, error: 'Invalid invitation target.' }, 400)
      }
      const tok = generateInviteToken()
      const issued = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.issue_invite_token(${organizationId}::uuid, ${kind}, ${targetId}::uuid, ${tok.hash}, 7) as r`,
      ])
      const meta = (issued[1] as Array<{ r: { invite_id?: string; email?: string; role?: string; expires_at?: string } }>)[0]?.r
      const inviteCode = await attachUniqueInviteCode(sql, identity.subject, organizationId, meta?.invite_id)
      const inviteUrl = buildInviteUrl(request, tok.raw)
      const joinUrl = buildJoinUrl(request)
      const recipientEmail = meta?.email ?? ''
      const role = meta?.role ?? (kind === 'employee' ? 'employee' : 'member')
      const ctxMeta = recipientEmail ? await getInviteEmailContext(sql, tok.hash) : {}
      const fullName = [ctxMeta.firstName, ctxMeta.lastName].filter(Boolean).join(' ') || undefined
      const emailSent = recipientEmail
        ? await trySendInviteEmail({
          to: recipientEmail,
          name: fullName,
          orgName: ctxMeta.orgName,
          role,
          inviteUrl,
          joinUrl,
          inviteCode,
          origin: resolveCanonicalOrigin(request),
        })
        : false
      if (emailSent) {
        await sql.transaction([
          sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
          sql`select app.mark_invite_sent(${organizationId}::uuid, ${kind}, ${targetId}::uuid, 'email')`,
        ]).catch(() => undefined)
      }
      return json({
        ok: true,
        data: {
          email: meta?.email ?? null,
          role: meta?.role ?? null,
          inviteUrl,
          joinUrl,
          inviteCode,
          emailSent,
          expiresAt: meta?.expires_at ?? null,
        },
      })
    }

    const build = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null
    if (!build) return json({ ok: false, error: 'Unknown request.' }, 400)
    let query: ReturnType<Sql>
    try { query = build(sql, organizationId, params) } catch { return json({ ok: false, error: 'Check the details you entered.' }, 400) }
    const result = await sql.transaction([sql`select set_config('app.auth_user_id', ${identity.subject}, true)`, query])
    const row = (result[1] as Array<{ r: unknown }>)[0]
    return json({ ok: true, data: row?.r ?? null })
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code === '42501') return json({ ok: false, error: 'Your role does not allow this.' }, 403)
    if (code === '22023' || code === '23514' || code === '22P02' || code === '23503') return json({ ok: false, error: 'Check the details you entered.' }, 400)
    if (code === '23505') return json({ ok: false, error: 'That already exists.' }, 409)
    if (code === '55000') return json({ ok: false, error: 'This action is not valid in the current state.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') return json({ ok: false, error: 'Database commands are not installed yet. Run the latest migrations.' }, 503)
    return json({ ok: false, error: 'The request could not be completed.' }, 503)
  }
}
