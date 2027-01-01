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

function buildInviteUrl(request: Request, rawToken: string): string {
  const origin = request.headers.get('origin') || new URL(request.url).origin
  return `${origin.replace(/\/+$/, '')}/accept-invite?token=${encodeURIComponent(rawToken)}`
}

function buildJoinUrl(request: Request): string {
  const origin = request.headers.get('origin') || new URL(request.url).origin
  return `${origin.replace(/\/+$/, '')}/accept-invite`
}

// Optional automatic email delivery when BREVO_API_KEY or RESEND_API_KEY is configured in Netlify.
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch))
}

async function trySendInviteEmail(input: { to: string; name?: string; role: string; inviteUrl: string; joinUrl?: string; inviteCode?: string | null }): Promise<boolean> {
  const fromEmail = process.env.REGISTAFY_MAIL_FROM?.trim() || ''
  const subject = 'Your Registafy invitation'
  const roleLabel = input.role.replace(/_/g, ' ')
  const greeting = input.name ? `Hello ${input.name},` : 'Hello,'
  const codeText = input.inviteCode ? `\n\nOr open ${input.joinUrl || input.inviteUrl} and enter your personal 6-digit invite code: ${input.inviteCode}` : ''
  const textBody = `${greeting}\n\nYou have been invited to join Registafy as ${roleLabel}.\nOpen this link to set up your account:\n${input.inviteUrl}${codeText}\n\nThis invitation is locked to ${input.to} and expires in 7 days (or immediately once used).`
  const codeHtml = input.inviteCode
    ? `<div style="margin:20px 0;padding:16px;background:#f4f7f5;border:1px solid #d9e2dd;border-radius:10px;text-align:center">
<div style="font-size:12px;color:#52615c;margin-bottom:6px">Your personal 6-digit invite code</div>
<div style="font-family:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:600;letter-spacing:0.28em;color:#2563eb">${escapeHtml(input.inviteCode)}</div>
${input.joinUrl ? `<div style="font-size:12px;color:#52615c;margin-top:8px">Enter it at <a href="${escapeHtml(input.joinUrl)}" style="color:#2563eb">${escapeHtml(input.joinUrl)}</a></div>` : ''}
</div>`
    : ''
  const htmlBody = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#17211d;line-height:1.5">
<p style="font-weight:600;font-size:18px;margin:0 0 16px;color:#2563eb">Registafy</p>
<p style="margin:0 0 12px">${escapeHtml(greeting)}</p>
<p style="margin:0 0 20px">You have been invited to join Registafy as <strong>${escapeHtml(roleLabel)}</strong>. Use the button below to accept your invitation and create your password.</p>
<p style="margin:0 0 16px"><a href="${escapeHtml(input.inviteUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Accept invitation</a></p>
${codeHtml}
<p style="margin:0 0 8px;font-size:12px;color:#52615c">Direct link:<br/><a href="${escapeHtml(input.inviteUrl)}" style="color:#2563eb;word-break:break-all">${escapeHtml(input.inviteUrl)}</a></p>
<p style="margin:16px 0 0;font-size:12px;color:#52615c">This single-use invitation is locked to ${escapeHtml(input.to)} and expires in 7 days (or immediately once used).</p>
</div>`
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
  reviewEvent: (sql, o, p) => sql`select app.review_attendance_event(${o}::uuid, ${uuid(p.eventId)}::uuid, ${text(p.decision, 3, 30)}, ${text(p.reason, 3, 1000)}) as r`,
  earlyLeave: (sql, o) => sql`select app.list_early_leave(${o}::uuid) as r`,
  requestEarlyLeave: (sql, o, p) => sql`select app.request_early_leave(${o}::uuid, ${date(p.workDate)}::date, ${text(p.reason, 3, 500)}) as r`,
  decideEarlyLeave: (sql, o, p) => sql`select app.decide_early_leave(${o}::uuid, ${uuid(p.requestId)}::uuid, ${p.approve === true}, ${text(p.reason, 3, 500)}) as r`,
  audit: (sql, o, p) => sql`select app.list_audit(${o}::uuid, ${int(p.limit ?? 50, 1, 200)}) as r`,
  myToday: (sql, o) => sql`select app.my_today(${o}::uuid) as r`,
  myUpcoming: (sql, o) => sql`select app.my_upcoming_shifts(${o}::uuid, 14) as r`,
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
  const organizationId = typeof body.organizationId === 'string' ? body.organizationId : ''
  if (!UUID.test(organizationId)) return json({ ok: false, error: 'Unknown request.' }, 400)
  const params = (body.params && typeof body.params === 'object' ? body.params : {}) as P

  try {
    const sql = neon(config.databaseUrl)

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
        const emailSent = await trySendInviteEmail({ to: parsed.email, name: `${parsed.first} ${parsed.last}`, role: 'employee', inviteUrl, joinUrl, inviteCode })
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
        const emailSent = await trySendInviteEmail({ to: parsed.email, role: parsed.role, inviteUrl, joinUrl, inviteCode })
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
      const emailSent = recipientEmail
        ? await trySendInviteEmail({ to: recipientEmail, role, inviteUrl, joinUrl, inviteCode })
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
