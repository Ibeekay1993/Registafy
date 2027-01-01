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

type Sql = ReturnType<typeof neon>
const ACTIONS: Record<string, (sql: Sql, org: string, p: P) => ReturnType<Sql>> = {
  overview: (sql, o) => sql`select app.org_overview(${o}::uuid) as r`,
  startTrial: (sql, o) => sql`select app.start_trial(${o}::uuid) as r`,
  activateOrganization: (sql, o) => sql`select app.activate_organization(${o}::uuid) as r`,
  members: (sql, o) => sql`select app.list_members(${o}::uuid) as r`,
  inviteMember: (sql, o, p) => sql`select app.invite_member(${o}::uuid, ${email(p.email)}, ${text(p.role, 3, 20)}) as r`,
  revokeInvitation: (sql, o, p) => sql`select app.revoke_invitation(${o}::uuid, ${uuid(p.invitationId)}::uuid) as r`,
  employees: (sql, o) => sql`select app.list_employees(${o}::uuid) as r`,
  createEmployee: (sql, o, p) => sql`select app.create_employee(${o}::uuid, ${text(p.number, 1, 40)}, ${text(p.first, 1, 80)}, ${text(p.last, 1, 80)}, ${email(p.email)}, ${optText(p.phone, 30)}, ${optText(p.department, 80)}, ${optText(p.title, 80)}) as r`,
  updateEmployeeStatus: (sql, o, p) => sql`select app.update_employee_status(${o}::uuid, ${uuid(p.employeeId)}::uuid, ${text(p.status, 3, 20)}, ${optText(p.reason, 500)}) as r`,
  devices: (sql, o) => sql`select app.list_devices(${o}::uuid) as r`,
  revokeDevice: (sql, o, p) => sql`select app.revoke_device(${o}::uuid, ${uuid(p.deviceId)}::uuid, ${text(p.reason, 3, 500)}) as r`,
  sites: (sql, o) => sql`select app.list_sites(${o}::uuid) as r`,
  createSite: (sql, o, p) => sql`select app.create_site(${o}::uuid, ${text(p.name, 2, 120)}, ${optText(p.address, 200)}, ${dec(p.latitude, -90, 90)}::numeric, ${dec(p.longitude, -180, 180)}::numeric, ${int(p.radius, 25, 5000)}, ${int(p.accuracyLimit ?? 50, 5, 500)}) as r`,
  toggleSiteStatus: (sql, o, p) => sql`select app.toggle_site_status(${o}::uuid, ${uuid(p.siteId)}::uuid, ${text(p.status, 6, 10)}) as r`,
  shifts: (sql, o) => sql`select app.list_shifts(${o}::uuid) as r`,
  createShift: (sql, o, p) => sql`select app.create_shift(${o}::uuid, ${text(p.name, 2, 80)}, ${time(p.start)}::time, ${time(p.end)}::time, ${int(p.grace ?? 10, 0, 240)}) as r`,
  assignShift: (sql, o, p) => sql`select app.assign_shift(${o}::uuid, ${uuid(p.employeeId)}::uuid, ${uuid(p.siteId)}::uuid, ${uuid(p.shiftId)}::uuid, ${date(p.date)}::date) as r`,
  assignments: (sql, o, p) => sql`select app.list_assignments(${o}::uuid, ${date(p.from)}::date, ${int(p.days ?? 7, 1, 31)}) as r`,
  attendance: (sql, o, p) => sql`select app.list_attendance(${o}::uuid, ${int(p.limit ?? 50, 1, 200)}, ${p.onlyReview === true}) as r`,
  reviewEvent: (sql, o, p) => sql`select app.review_attendance_event(${o}::uuid, ${uuid(p.eventId)}::uuid, ${text(p.decision, 3, 30)}, ${text(p.reason, 3, 1000)}) as r`,
  earlyLeave: (sql, o) => sql`select app.list_early_leave(${o}::uuid) as r`,
  requestEarlyLeave: (sql, o, p) => sql`select app.request_early_leave(${o}::uuid, ${date(p.workDate)}::date, ${text(p.reason, 3, 500)}) as r`,
  decideEarlyLeave: (sql, o, p) => sql`select app.decide_early_leave(${o}::uuid, ${uuid(p.requestId)}::uuid, ${p.approve === true}, ${text(p.reason, 3, 500)}) as r`,
  audit: (sql, o, p) => sql`select app.list_audit(${o}::uuid, ${int(p.limit ?? 50, 1, 200)}) as r`,
  myToday: (sql, o) => sql`select app.my_today(${o}::uuid) as r`,
  myAttendance: (sql, o) => sql`select app.my_attendance(${o}::uuid, 30) as r`,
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
  const build = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null
  if (!build || typeof body.organizationId !== 'string' || !UUID.test(body.organizationId)) {
    return json({ ok: false, error: 'Unknown request.' }, 400)
  }
  const params = (body.params && typeof body.params === 'object' ? body.params : {}) as P
  try {
    const sql = neon(config.databaseUrl)
    let query: ReturnType<Sql>
    try { query = build(sql, body.organizationId, params) } catch { return json({ ok: false, error: 'Check the details you entered.' }, 400) }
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
