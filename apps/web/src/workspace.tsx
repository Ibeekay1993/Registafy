import { FormEvent, ReactNode, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import {
  CalendarDays,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Copy,
  DoorOpen,
  Download,
  Fingerprint,
  History,
  LayoutDashboard,
  Link2,
  LoaderCircle,
  LogOut,
  MapPin,
  Menu,
  ScrollText,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { BiometricsPanel, CameraFaceCapture, FaceProfileCard, friendlyBioError, isPlatformBiometricSupported, listBiometrics, verifyBiometric, type FaceCaptureResult } from './biometrics'
import { CustomSelect } from './components/CustomSelect'
import { InstallAppButton } from './components/InstallAppButton'
import { SkeletonRows } from './components/LoadingState'
import {
  LOCATION_SOURCE_LABEL,
  capturePreciseLocation,
  formatAccuracy,
  isValidCoordinatePair,
  type LocationSource,
} from './lib/precise-location'

const SiteMapPicker = lazy(() => import('./components/SiteMapPicker').then(m => ({ default: m.SiteMapPicker })))

export type Role = 'owner' | 'admin' | 'hr_manager' | 'supervisor' | 'auditor' | 'employee'
type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Ctx = { token: string; getFreshToken?: () => Promise<string | null>; organizationId: string; role: Role }
type PageId = 'overview' | 'people' | 'sites' | 'roster' | 'review' | 'attendance' | 'leave' | 'devices' | 'audit' | 'today' | 'shifts' | 'history' | 'security' | 'plans'

const NAV: Record<Role, PageId[]> = {
  owner: ['overview', 'people', 'sites', 'roster', 'review', 'attendance', 'leave', 'devices', 'audit', 'security', 'plans'],
  admin: ['overview', 'people', 'sites', 'roster', 'review', 'attendance', 'leave', 'devices', 'audit', 'security', 'plans'],
  hr_manager: ['overview', 'people', 'sites', 'roster', 'review', 'attendance', 'leave', 'devices', 'security'],
  supervisor: ['overview', 'review', 'roster', 'attendance', 'leave', 'security'],
  auditor: ['overview', 'attendance', 'devices', 'audit', 'security'],
  employee: ['today', 'shifts', 'history', 'leave', 'security'],
}

const LABEL: Record<PageId, [string, typeof Users]> = {
  overview: ['Overview', LayoutDashboard],
  people: ['People', Users],
  sites: ['Sites', MapPin],
  roster: ['Roster', CalendarDays],
  review: ['Review', ClipboardCheck],
  attendance: ['Attendance', Clock],
  leave: ['Early leave', DoorOpen],
  devices: ['Devices', Smartphone],
  audit: ['Audit log', ScrollText],
  today: ['Clock in', Clock],
  shifts: ['Shifts', CalendarDays],
  history: ['History', History],
  security: ['Biometrics', Fingerprint],
  plans: ['Plans', Sparkles],
}

const ROLE_NAME: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  hr_manager: 'HR manager',
  supervisor: 'Supervisor',
  auditor: 'Auditor',
  employee: 'Employee',
}

const MANAGE_PEOPLE: Role[] = ['owner', 'admin', 'hr_manager']
const APPROVERS: Role[] = ['owner', 'admin', 'hr_manager', 'supervisor']

const REASONS: Record<string, string> = {
  LOC_OUTSIDE_FENCE: 'Outside site boundary',
  LOC_LOW_ACCURACY: 'GPS accuracy too low',
  LOC_LOW_ACCURACY_SECOND_FACTOR: 'Weak GPS, confirmed by site code',
  LOC_INVALID_ACCURACY: 'Invalid GPS accuracy reading',
  LOC_FUTURE_TIMESTAMP: 'Location timestamp is in the future',
  LOC_BOUNDARY_UNCERTAIN: 'Too close to boundary for GPS accuracy',
  LOC_STALE: 'Location fix too old',
  LOC_MISSING: 'Location missing',
  EARLY_CLOCK_OUT: 'Early clock-out needs approval',
  ALREADY_CLOCKED_IN: 'Already clocked in',
  NOT_CLOCKED_IN: 'Not clocked in',
  DEVICE_NOT_BOUND: 'Device not bound',
  DEVICE_INTEGRITY_FAIL: 'Device integrity check failed',
  FACE_FAILED: 'Face verification pending provider',
  FACE_PENDING_PROVIDER: 'Face photo visual check only',
  LATE_CLOCK_IN: 'Late arrival',
  TIME_DRIFT: 'Device clock differs from server',
  CHANNEL_WEAK_EVIDENCE: 'Recorded from web browser',
  NO_SCHEDULED_SHIFT: 'No shift scheduled today',
  DELAYED_SYNC: 'Synced late',
  SITE_HAS_NO_GEOFENCE: 'Site boundary not set',
  SITE_INACTIVE: 'Site is inactive',
  SITE_NOT_VERIFIED: 'Site pin not yet verified by admin',
}

const reasonText = (codes: string[] = []) => codes.map(c => REASONS[c] ?? c)

async function api<T = Row>(ctx: Ctx, action: string, params: Row = {}): Promise<T> {
  const send = (tok: string) => fetch('/api/workspace', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ organizationId: ctx.organizationId, action, params }),
  })
  let response = await send(ctx.token)
  // Auto-refresh expired JWT once silently so buttons like Save schedule never break after idle time.
  if (response.status === 401 && ctx.getFreshToken) {
    const fresh = await ctx.getFreshToken()
    if (fresh) response = await send(fresh)
  }
  const body = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; data?: T }
  if (!response.ok || !body.ok) throw new Error(body.error || 'Request failed')
  return body.data as T
}

// In-memory SWR cache per workspace session: switching tabs renders in 0ms and refreshes quietly.
const swrCache = new Map<string, unknown>()
const cacheKey = (org: string, action: string, key: string) => `${org}:${action}:${key}`

const LIVE_EVENT = 'registafy:refresh'
function broadcastRefresh(org: string) {
  try {
    window.dispatchEvent(new CustomEvent(LIVE_EVENT, { detail: { org } }))
  } catch { /* ignore */ }
}

function clearOrgCache(org: string) {
  for (const k of swrCache.keys()) {
    if (k.startsWith(`${org}:`)) swrCache.delete(k)
  }
  broadcastRefresh(org)
}

function csvCell(v: unknown): string {
  const raw = String(v ?? '')
  // Neutralize spreadsheet formula injection (=, +, -, @) per OWASP CSV best practice.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return `"${safe.replace(/"/g, '""')}"`
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]) {
  const lines = [headers.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))]
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function useLoad<T = Row>(ctx: Ctx, action: string, params: Row = {}, liveMs = 12_000) {
  const key = JSON.stringify(params)
  const ck = cacheKey(ctx.organizationId, action, key)
  const [data, setData] = useState<T | null>(() => (swrCache.has(ck) ? (swrCache.get(ck) as T) : null))
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(() => !swrCache.has(ck))
  const lastJsonRef = useRef<string>(swrCache.has(ck) ? JSON.stringify(swrCache.get(ck)) : '')
  const inFlightRef = useRef(false)

  const reload = useCallback(async (silent = false) => {
    if (!ctx.token || inFlightRef.current) return
    inFlightRef.current = true
    if (!silent && !swrCache.has(ck)) setLoading(true)
    if (!silent) setError('')
    try {
      const fresh = await api<T>(ctx, action, JSON.parse(key))
      const serialized = JSON.stringify(fresh)
      swrCache.set(ck, fresh)
      if (serialized !== lastJsonRef.current) {
        lastJsonRef.current = serialized
        setData(fresh)
      }
      if (silent) setError('')
    } catch (e) {
      if (!silent) setError(e instanceof Error ? e.message : 'Could not load')
    } finally {
      inFlightRef.current = false
      if (!silent) setLoading(false)
    }
  }, [ctx.token, ctx.organizationId, ctx.role, action, key, ck])

  useEffect(() => { void reload(false) }, [reload])

  // Real-time background sync: refreshes quietly while visible, on tab return, reconnect, and after mutations.
  useEffect(() => {
    if (!ctx.token || liveMs <= 0) return
    const tick = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void reload(true)
      }
    }
    const timer = window.setInterval(tick, liveMs)
    const onVisible = () => { if (document.visibilityState === 'visible') void reload(true) }
    const onOnline = () => void reload(true)
    const onBroadcast = (e: Event) => {
      const detail = (e as CustomEvent<{ org?: string }>).detail
      if (!detail?.org || detail.org === ctx.organizationId) void reload(true)
    }
    window.addEventListener('focus', tick)
    window.addEventListener('online', onOnline)
    window.addEventListener(LIVE_EVENT, onBroadcast)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
      window.removeEventListener('online', onOnline)
      window.removeEventListener(LIVE_EVENT, onBroadcast)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ctx.token, ctx.organizationId, liveMs, reload])

  return { data, error, loading, reload: () => reload(false) }
}

const fmt = (iso?: string) => iso ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''
const todayIso = () => new Date().toISOString().slice(0, 10)

function Chip({ value }: { value: string }) {
  const tone = value === 'accepted' || value === 'approved' || value === 'active' || value === 'low' ? 'ok'
    : value === 'rejected' || value === 'declined' || value === 'high' || value === 'revoked' || value === 'suspended' ? 'bad'
      : value === 'review' || value === 'pending' || value === 'medium' || value === 'invited' || value === 'trial' ? 'warn'
        : 'neutral'
  return <span className={`wk-chip wk-${tone}`}>{value.replace(/_/g, ' ')}</span>
}

function State({ loading, error }: { loading: boolean; error: string }) {
  if (loading) return <SkeletonRows rows={3} />
  if (error) return <div className="wk-state wk-error" role="alert">{error}</div>
  return null
}

function Card({ title, children, action }: { title?: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="wk-card">
      {(title || action) && <div className="wk-card-head"><h3>{title}</h3>{action}</div>}
      {children}
    </section>
  )
}

function Empty({ text }: { text: string }) { return <p className="wk-empty">{text}</p> }
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="wk-field"><span>{label}</span>{children}</label> }

function useAction(ctx: Ctx, after?: () => void) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const run = async (action: string, params: Row, success = 'Saved') => {
    setBusy(true); setMsg(null)
    try { await api(ctx, action, params); clearOrgCache(ctx.organizationId); setMsg({ ok: true, text: success }); after?.(); return true }
    catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not save' }); return false }
    finally { setBusy(false) }
  }
  return { busy, msg, run }
}

function Msg({ msg }: { msg: { ok: boolean; text: string } | null }) {
  return msg ? <p className={`wk-msg ${msg.ok ? 'wk-msg-ok' : 'wk-msg-bad'}`} role="status">{msg.text}</p> : null
}

/* ---------------- Overview ---------------- */
function Overview({ ctx, go, orgSlug }: { ctx: Ctx; go: (p: PageId) => void; orgSlug?: string }) {
  const { data, error, loading, reload } = useLoad(ctx, 'overview')
  const policy = useLoad<{ has_default_site?: boolean; require_site_geofence?: boolean }>(ctx, 'checkinPolicy')
  const act = useAction(ctx, reload)
  const [copiedLink, setCopiedLink] = useState(false)
  const slug = orgSlug || data?.organization?.slug || ''
  const companyUrl = slug ? `${window.location.origin}/o/${slug}` : ''
  const copyCompanyUrl = async () => {
    if (!companyUrl) return
    try { await navigator.clipboard.writeText(companyUrl) } catch { /* ignore */ }
    setCopiedLink(true)
    window.setTimeout(() => setCopiedLink(false), 2000)
  }
  const c = data?.counts ?? {}
  const stats: [string, number, PageId | null][] = [
    ['Active staff', c.employees_active, 'people'],
    ['Events today', c.events_today, 'attendance'],
    ['Pending review', c.open_reviews, 'review'],
    ['Early leave', c.pending_early_leave, 'leave'],
  ]
  const secondary: [string, number, PageId | null][] = [
    ['Invited staff', c.employees_invited, 'people'],
    ['Active sites', c.sites, 'sites'],
    ['Bound devices', c.active_devices, 'devices'],
  ]

  return (
    <>
      <State loading={loading} error={error} />
      {data && policy.data && !policy.data.has_default_site && MANAGE_PEOPLE.includes(ctx.role) && (
        <div className="face-prompt-banner" role="status">
          <div>
            <b>Geofence not active</b>
            <span>Link a Default site to block off-site clock-ins</span>
          </div>
          <button type="button" className="wk-btn wk-small" onClick={() => go('sites')}>
            <MapPin size={14} /> Set up site
          </button>
        </div>
      )}
      {data && (
        <>
          {(data.organization.status === 'pending' || data.organization.status === 'trial') && ctx.role === 'owner' && (
            <Card
              title={data.organization.status === 'pending' ? 'Workspace pending' : 'Trial active'}
              action={
                <div className="wk-btn-row">
                  {data.organization.status === 'pending' && (
                    <button className="wk-btn wk-ghost wk-small" disabled={act.busy} onClick={() => void act.run('startTrial', {}, 'Trial started')}>
                      Start trial
                    </button>
                  )}
                  <button className="wk-btn wk-small" disabled={act.busy} onClick={() => void act.run('activateOrganization', {}, 'Workspace activated')}>
                    Activate
                  </button>
                </div>
              }
            >
              <p className="wk-hint">
                {data.organization.status === 'pending'
                  ? 'Activate to enable attendance'
                  : 'Activate for live operations'}
              </p>
              <Msg msg={act.msg} />
            </Card>
          )}

          <div className="wk-tiles">
            {stats.map(([label, n, page]) => (
              <button
                key={label}
                className="wk-tile"
                disabled={!page || !NAV[ctx.role].includes(page)}
                onClick={() => page && go(page)}
              >
                <span>{label}</span>
                <b>{n ?? 0}</b>
              </button>
            ))}
          </div>

          <div className="wk-split">
            <Card title="Operations">
              <div className="wk-list-rows">
                {secondary.map(([label, n, page]) => (
                  <div className="wk-list-row" key={label}>
                    <span>{label}</span>
                    <button
                      type="button"
                      className="wk-row-link"
                      disabled={!page || !NAV[ctx.role].includes(page)}
                      onClick={() => page && go(page)}
                    >
                      {n ?? 0}
                    </button>
                  </div>
                ))}
              </div>
            </Card>

            <Card
              title="Workspace"
              action={NAV[ctx.role].includes('plans') ? (
                <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => go('plans')}>
                  Plans
                </button>
              ) : undefined}
            >
              <div className="wk-list-rows">
                <div className="wk-list-row"><span>Organisation</span><b>{data.organization.name}</b></div>
                {companyUrl && (
                  <div className="wk-list-row">
                    <span>Company link</span>
                    <button type="button" className="wk-row-link mono" style={{ fontSize: 12 }} onClick={() => void copyCompanyUrl()}>
                      {copiedLink ? 'Copied' : `/o/${slug}`}
                    </button>
                  </div>
                )}
                <div className="wk-list-row"><span>Plan</span><span className="wk-chip wk-ok">Free</span></div>
                <div className="wk-list-row"><span>Role</span><b>{ROLE_NAME[ctx.role]}</b></div>
                <div className="wk-list-row"><span>Status</span><Chip value={data.organization.status} /></div>
                <div className="wk-list-row"><span>Timezone</span><b className="mono">{data.organization.timezone}</b></div>
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  )
}

/* ---------------- People ---------------- */
type ActiveInvite = {
  kind: 'employee' | 'member'
  targetId: string
  email: string
  url: string
  joinUrl?: string | null
  inviteCode?: string | null
  role?: string
  emailSent?: boolean
}

function InviteBadge({ status, sentAt, sentVia }: { status: string; sentAt?: string | null; sentVia?: string | null }) {
  if (status === 'active') return <span className="wk-chip wk-ok">Activated</span>
  if (sentAt) {
    const channel = sentVia === 'whatsapp' ? 'WhatsApp' : sentVia === 'email' ? 'Email sent' : 'Copied'
    return (
      <div className="invite-status-cell">
        <span className="wk-chip wk-warn">{channel}</span>
        <small className="mono">{fmt(sentAt)}</small>
      </div>
    )
  }
  return <span className="wk-chip wk-neutral">Not shared</span>
}

function InviteLinkModal({
  invite,
  onShared,
  onClose,
}: {
  invite: ActiveInvite
  onShared: (via: 'copy' | 'whatsapp' | 'email') => void
  onClose: () => void
}) {
  const [feedback, setFeedback] = useState('')
  const subject = 'Your Registafy invitation'
  const roleLabel = invite.role ? ` as ${invite.role.replace(/_/g, ' ')}` : ''
  const codeLine = invite.inviteCode
    ? `\n\nOr go to ${invite.joinUrl || `${window.location.origin}/accept-invite`} and enter your 6-digit invite code: ${invite.inviteCode}`
    : ''
  const shareText = `You've been invited to join Registafy${roleLabel}. Set up your account here: ${invite.url}${codeLine}`
  const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(invite.email)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(shareText)}`
  const mailtoUrl = `mailto:${encodeURIComponent(invite.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(shareText)}`

  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value) } catch { /* manual fallback */ }
    onShared('copy')
    setFeedback(label)
  }

  return (
    <div className="bio-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="invite-modal-title" onClick={onClose}>
      <div className="bio-modal" onClick={e => e.stopPropagation()}>
        <div className="bio-modal-head">
          <h3 id="invite-modal-title">{invite.emailSent ? 'Invitation sent' : 'Share invite link'}</h3>
          <button type="button" className="wk-icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        {invite.emailSent ? (
          <p className="wk-msg wk-msg-ok" style={{ margin: 0 }}>
            Sent to <b>{invite.email}</b> · expires in 7 days
          </p>
        ) : (
          <p className="wk-hint">
            Single-use invite for <b>{invite.email}</b> · expires in 7 days
          </p>
        )}
        {invite.inviteCode && (
          <div className="invite-code-box">
            <div>
              <span className="wk-hint" style={{ display: 'block', fontSize: 12 }}>6-digit code</span>
              <strong className="invite-code-digits mono">{invite.inviteCode}</strong>
            </div>
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => void copy(invite.inviteCode!, '6-digit code copied.')}>
              <Copy size={14} /> Copy code
            </button>
          </div>
        )}
        <div className="invite-url-row">
          <input readOnly value={invite.url} onFocus={e => e.currentTarget.select()} aria-label="Invite link" />
          <button type="button" className="wk-btn wk-small" onClick={() => void copy(invite.url, 'Link copied to clipboard.')}>
            <Copy size={14} /> Copy
          </button>
        </div>
        {!invite.emailSent && (
          <div className="invite-share-row">
            <a
              className="wk-btn wk-ghost wk-small"
              href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}
              target="_blank"
              rel="noreferrer"
              onClick={() => { onShared('whatsapp'); setFeedback('Opened WhatsApp. Click Send there, then close this window.') }}
            >
              WhatsApp
            </a>
            <a
              className="wk-btn wk-ghost wk-small"
              href={gmailUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => { onShared('email'); setFeedback('Opened Gmail compose. Click Send in Gmail, then close this window.') }}
            >
              Open in Gmail
            </a>
            <a
              className="wk-btn wk-ghost wk-small"
              href={mailtoUrl}
              onClick={() => { onShared('email'); setFeedback('Opened your default mail app. If nothing opened, use Gmail or Copy.') }}
            >
              Email app
            </a>
          </div>
        )}
        {invite.emailSent && (
          <div className="invite-share-row" style={{ alignItems: 'center' }}>
            <span className="wk-hint" style={{ fontSize: 12, marginRight: 'auto' }}>Optional backup:</span>
            <a
              className="wk-btn wk-ghost wk-small"
              href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}
              target="_blank"
              rel="noreferrer"
              onClick={() => { onShared('whatsapp'); setFeedback('Opened WhatsApp. Click Send there, then close this window.') }}
            >
              Also ping on WhatsApp
            </a>
          </div>
        )}
        {feedback && <p className="wk-msg wk-msg-ok" style={{ margin: 0 }}>{feedback}</p>}
        {!invite.emailSent && (
          <p className="wk-hint" style={{ fontSize: 12 }}>
            Email failed — share via WhatsApp, Gmail, or Copy
          </p>
        )}
        <div className="bio-modal-actions">
          <button type="button" className="wk-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  )
}

function People({ ctx }: { ctx: Ctx }) {
  const emp = useLoad<Row[]>(ctx, 'employees')
  const mem = useLoad(ctx, 'members')
  const sitesList = useLoad<Row[]>(ctx, 'sites')
  const faceStats = useLoad<Array<{ employee_id: string; enrolled: boolean; updated_at?: string }>>(ctx, 'employeeFaceStatus')
  const canManage = MANAGE_PEOPLE.includes(ctx.role)
  const canInvite = ctx.role === 'owner' || ctx.role === 'admin'
  const statusAct = useAction(ctx, () => { clearOrgCache(ctx.organizationId); void emp.reload(); void mem.reload() })
  const invite = useAction(ctx, () => { clearOrgCache(ctx.organizationId); void mem.reload() })
  const [latestInvite, setLatestInvite] = useState<ActiveInvite | null>(null)
  const [resendPicker, setResendPicker] = useState<{ kind: 'employee' | 'member'; targetId: string; email: string; role?: string } | null>(null)
  const [facePreview, setFacePreview] = useState<{ name: string; url: string; updatedAt?: string } | null>(null)
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>({})
  const [roleMsg, setRoleMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [roleBusy, setRoleBusy] = useState<string | null>(null)
  const faceMap = new Set((faceStats.data ?? []).filter(x => x.enrolled).map(x => x.employee_id))
  const activeSites = (sitesList.data ?? []).filter(s => s.status === 'active')
  const viewFacePhoto = async (empId: string, empName: string) => {
    try {
      const out = await api<{ enrolled: boolean; photo_data_url?: string; updated_at?: string }>(ctx, 'employeeFacePhoto', { employeeId: empId })
      if (out?.enrolled && out.photo_data_url) setFacePreview({ name: empName, url: out.photo_data_url, updatedAt: out.updated_at })
    } catch { /* ignore */ }
  }
  const [linkBusy, setLinkBusy] = useState<string | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [empMsg, setEmpMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [invMsg, setInvMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [f, setF] = useState({ number: '', first: '', last: '', email: '', department: '', title: '', assignedSiteId: '' })
  const [inv, setInv] = useState({ email: '', role: 'supervisor' })

  const submitEmp = async (e: FormEvent) => {
    e.preventDefault()
    setLatestInvite(null); setEmpMsg(null); setFormBusy(true)
    try {
      const out = await api<{ id?: string; email?: string; inviteUrl?: string | null; joinUrl?: string | null; inviteCode?: string | null; emailSent?: boolean }>(
        ctx,
        'createEmployee',
        { ...f, assignedSiteId: f.assignedSiteId || null },
      )
      if (out?.inviteUrl && out?.id) {
        setLatestInvite({ kind: 'employee', targetId: out.id, email: out.email || f.email, url: out.inviteUrl, joinUrl: out.joinUrl, inviteCode: out.inviteCode, role: 'employee', emailSent: out.emailSent === true })
        setEmpMsg({ ok: true, text: out.emailSent ? `Employee added and invite email sent to ${out.email || f.email}.` : 'Employee added. Share the invite link or 6-digit code to activate their account.' })
      } else {
        setEmpMsg({ ok: true, text: 'Employee added.' })
      }
      setF({ number: '', first: '', last: '', email: '', department: '', title: '', assignedSiteId: '' })
      clearOrgCache(ctx.organizationId)
      await emp.reload()
    } catch (err) {
      setEmpMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not add employee' })
    } finally {
      setFormBusy(false)
    }
  }
  const submitInv = async (e: FormEvent) => {
    e.preventDefault()
    setLatestInvite(null); setInvMsg(null); setFormBusy(true)
    try {
      const out = await api<{ id?: string; email?: string; role?: string; inviteUrl?: string | null; joinUrl?: string | null; inviteCode?: string | null; emailSent?: boolean }>(ctx, 'inviteMember', inv)
      if (out?.inviteUrl && out?.id) {
        setLatestInvite({ kind: 'member', targetId: out.id, email: out.email || inv.email, url: out.inviteUrl, joinUrl: out.joinUrl, inviteCode: out.inviteCode, role: out.role || inv.role, emailSent: out.emailSent === true })
        setInvMsg({ ok: true, text: out.emailSent ? `Invitation email sent to ${out.email || inv.email}.` : 'Invitation created. Share the link or 6-digit code to activate their account.' })
      } else {
        setInvMsg({ ok: true, text: 'Invitation saved.' })
      }
      setInv({ email: '', role: 'supervisor' })
      clearOrgCache(ctx.organizationId)
      await mem.reload()
    } catch (err) {
      setInvMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not create invitation' })
    } finally {
      setFormBusy(false)
    }
  }
  const regen = async (kind: 'employee' | 'member', targetId: string, fallbackEmail: string, role?: string, sendEmail = true) => {
    setLinkBusy(targetId)
    setResendPicker(null)
    try {
      const out = await api<{ email?: string; inviteUrl?: string; joinUrl?: string | null; inviteCode?: string | null; role?: string; emailSent?: boolean }>(
        ctx,
        'regenerateInvite',
        { kind, targetId, sendEmail },
      )
      if (out?.inviteUrl) {
        setLatestInvite({ kind, targetId, email: out.email || fallbackEmail, url: out.inviteUrl, joinUrl: out.joinUrl, inviteCode: out.inviteCode, role: out.role || role, emailSent: out.emailSent === true })
        clearOrgCache(ctx.organizationId)
        if (kind === 'employee') await emp.reload()
        else await mem.reload()
      }
    } catch (err) {
      const msg = { ok: false, text: err instanceof Error ? err.message : 'Could not generate invite link' }
      if (kind === 'employee') setEmpMsg(msg); else setInvMsg(msg)
    } finally {
      setLinkBusy(null)
    }
  }
  const changeRole = async (m: Row) => {
    const newRole = roleDraft[m.id]
    if (!newRole || newRole === m.role) return
    setRoleBusy(m.id); setRoleMsg(null)
    try {
      const out = await api<{ email?: string; new_role?: string; changed?: boolean; emailSent?: boolean }>(
        ctx,
        'changeMemberRole',
        { membershipId: m.id, newRole },
      )
      const label = ROLE_NAME[(out?.new_role || newRole) as Role] ?? newRole
      setRoleMsg({
        ok: true,
        text: out?.emailSent
          ? `${m.email} updated to ${label} · email sent & dashboard banner queued.`
          : `${m.email} updated to ${label} · dashboard banner queued.`,
      })
      clearOrgCache(ctx.organizationId)
      await mem.reload()
    } catch (err) {
      setRoleMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not change role' })
    } finally {
      setRoleBusy(null)
    }
  }
  const markShared = async (via: 'copy' | 'whatsapp' | 'email') => {
    if (!latestInvite) return
    try {
      await api(ctx, 'markInviteSent', { kind: latestInvite.kind, targetId: latestInvite.targetId, via })
      clearOrgCache(ctx.organizationId)
      if (latestInvite.kind === 'employee') await emp.reload()
      else await mem.reload()
    } catch {
      // Non-fatal: link was already copied/opened.
    }
  }

  return (
    <>
      {resendPicker && (
        <div className="bio-modal-backdrop" role="dialog" aria-modal="true" onClick={() => setResendPicker(null)}>
          <div className="bio-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 380 }}>
            <div className="bio-modal-head">
              <h3>Resend invitation</h3>
              <button type="button" className="wk-icon-btn" onClick={() => setResendPicker(null)} aria-label="Close"><X size={16} /></button>
            </div>
            <p className="wk-hint" style={{ margin: 0 }}>
              Choose how to send a fresh invite to <b>{resendPicker.email}</b>.
            </p>
            <div style={{ display: 'grid', gap: 8 }}>
              <button type="button" className="wk-btn" onClick={() => void regen(resendPicker.kind, resendPicker.targetId, resendPicker.email, resendPicker.role, true)}>
                Send by email
              </button>
              <button type="button" className="wk-btn wk-ghost" onClick={() => void regen(resendPicker.kind, resendPicker.targetId, resendPicker.email, resendPicker.role, false)}>
                Share on WhatsApp / copy link
              </button>
            </div>
          </div>
        </div>
      )}
      {latestInvite && (
        <InviteLinkModal
          invite={latestInvite}
          onShared={via => void markShared(via)}
          onClose={() => setLatestInvite(null)}
        />
      )}
      {facePreview && (
        <div className="bio-modal-backdrop" role="dialog" aria-modal="true" onClick={() => setFacePreview(null)}>
          <div className="bio-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 340, textAlign: 'center' }}>
            <div className="bio-modal-head">
              <h3>{facePreview.name}</h3>
              <button type="button" className="wk-icon-btn" onClick={() => setFacePreview(null)} aria-label="Close"><X size={16} /></button>
            </div>
            <img src={facePreview.url} alt={`${facePreview.name} locked KYC`} style={{ width: 220, height: 220, borderRadius: 12, objectFit: 'cover', margin: '0 auto' }} />
            <p className="wk-hint" style={{ fontSize: 12 }}>
              Locked KYC reference{facePreview.updatedAt ? ` · ${fmt(facePreview.updatedAt)}` : ''}.
            </p>
            <div className="bio-modal-actions" style={{ justifyContent: 'center' }}>
              <button type="button" className="wk-btn" onClick={() => setFacePreview(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {canManage && (
        <Card title="Add employee">
          <form className="wk-form" onSubmit={e => void submitEmp(e)}>
            <Field label="Number"><input required maxLength={40} value={f.number} onChange={e => setF({ ...f, number: e.target.value })} placeholder="EMP-001" /></Field>
            <Field label="First name"><input required value={f.first} onChange={e => setF({ ...f, first: e.target.value })} /></Field>
            <Field label="Last name"><input required value={f.last} onChange={e => setF({ ...f, last: e.target.value })} /></Field>
            <Field label="Work email"><input required type="email" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></Field>
            <Field label="Department"><input value={f.department} onChange={e => setF({ ...f, department: e.target.value })} /></Field>
            <Field label="Title"><input value={f.title} onChange={e => setF({ ...f, title: e.target.value })} /></Field>
            {activeSites.length > 0 && (
              <Field label="Office location">
                <CustomSelect
                  value={f.assignedSiteId}
                  onChange={v => setF({ ...f, assignedSiteId: v })}
                  ariaLabel="Office location"
                  options={[
                    { value: '', label: 'Use organisation default' },
                    ...activeSites.map(s => ({ value: String(s.id), label: String(s.name) })),
                  ]}
                />
              </Field>
            )}
            <div className="wk-actions"><button className="wk-btn" disabled={formBusy}>{formBusy ? 'Sending…' : 'Add & send invite'}</button></div>
          </form>
          <Msg msg={empMsg} />
        </Card>
      )}

      <Card title="Employees">
        <State loading={emp.loading} error={emp.error} />
        <Msg msg={statusAct.msg} />
        {emp.data && (emp.data.length ? (
          <div className="wk-scroll">
            <table className="wk-table">
              <thead>
                <tr><th>No.</th><th>Name</th><th>Email</th><th>Office</th><th>KYC</th><th>Invite status</th>{canManage && <th />}</tr>
              </thead>
              <tbody>
                {emp.data.map(r => (
                  <tr key={r.id}>
                    <td className="mono">{r.employee_number}</td>
                    <td>{r.name}<small>{r.department ?? ''}</small></td>
                    <td>{r.work_email}</td>
                    <td>
                      {canManage && activeSites.length > 1 ? (
                        <select
                          aria-label={`Office for ${r.name}`}
                          value={r.assigned_site_id ?? ''}
                          onChange={e => void statusAct.run('updateEmployeeSite', { employeeId: r.id, siteId: e.target.value || null }, 'Office location updated')}
                          style={{ fontSize: 12, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)' }}
                        >
                          <option value="">Default</option>
                          {activeSites.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                        </select>
                      ) : (r.assigned_site_name ?? 'Default')}
                    </td>
                    <td>
                      {faceMap.has(r.id) ? (
                        <button type="button" className="wk-row-link" onClick={() => void viewFacePhoto(r.id, r.name)}>
                          <span className="wk-chip wk-ok">Locked</span>
                        </button>
                      ) : (
                        <span className="wk-chip wk-warn">Pending</span>
                      )}
                    </td>
                    <td><InviteBadge status={r.status} sentAt={r.invite_sent_at} sentVia={r.invite_sent_via} /></td>
                    {canManage && (
                      <td className="wk-align-right">
                        <div className="wk-btn-row">
                          {r.status === 'invited' && (
                            <button className="wk-btn wk-ghost wk-small" disabled={linkBusy === r.id} onClick={() => setResendPicker({ kind: 'employee', targetId: r.id, email: r.work_email, role: 'employee' })}>
                              <Link2 size={13} /> {linkBusy === r.id ? 'Sending…' : 'Resend invite'}
                            </button>
                          )}
                          {r.status === 'active' && (
                            <button className="wk-btn wk-ghost wk-small" disabled={statusAct.busy} onClick={() => void statusAct.run('updateEmployeeStatus', { employeeId: r.id, status: 'suspended' }, 'Employee suspended')}>
                              Suspend
                            </button>
                          )}
                          {r.status === 'suspended' && (
                            <button className="wk-btn wk-ghost wk-small" disabled={statusAct.busy} onClick={() => void statusAct.run('updateEmployeeStatus', { employeeId: r.id, status: 'active' }, 'Employee restored')}>
                              Restore
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty text="No employees yet" />)}
      </Card>

      {mem.data && (
        <Card title="Roles & invitations">
          {canInvite && (
            <form className="wk-form wk-inline" onSubmit={e => void submitInv(e)} style={{ marginBottom: 16 }}>
              <Field label="Email"><input required type="email" value={inv.email} onChange={e => setInv({ ...inv, email: e.target.value })} placeholder="name@company.com" /></Field>
              <Field label="Role">
                <CustomSelect
                  value={inv.role}
                  onChange={role => setInv({ ...inv, role })}
                  ariaLabel="Role"
                  options={[
                    { value: 'supervisor', label: 'Supervisor', meta: 'Review attendance & assign shifts' },
                    { value: 'hr_manager', label: 'HR manager', meta: 'Manage staff, sites & roster' },
                    { value: 'auditor', label: 'Auditor', meta: 'Read-only attendance & audit log' },
                    ...(ctx.role === 'owner' ? [{ value: 'admin', label: 'Admin', meta: 'Full workspace management' }] : []),
                  ]}
                />
              </Field>
              <button className="wk-btn" disabled={formBusy}>{formBusy ? 'Sending…' : 'Send invite'}</button>
            </form>
          )}
          <Msg msg={roleMsg ?? invMsg ?? invite.msg} />
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Email</th><th>Role</th><th>Status</th>{canInvite && <th />}</tr></thead>
              <tbody>
                {mem.data.members.map((m: Row) => {
                  const canEditRole = canInvite && m.role !== 'owner' && !(m.role === 'admin' && ctx.role !== 'owner')
                  const draft = roleDraft[m.id] ?? m.role
                  return (
                    <tr key={m.id || m.email + m.role}>
                      <td>{m.email}</td>
                      <td>
                        {canEditRole ? (
                          <select
                            aria-label={`Role for ${m.email}`}
                            value={draft}
                            onChange={e => setRoleDraft(prev => ({ ...prev, [m.id]: e.target.value }))}
                            style={{ fontSize: 13, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--border)' }}
                          >
                            <option value="employee">Employee</option>
                            <option value="supervisor">Supervisor</option>
                            <option value="hr_manager">HR manager</option>
                            <option value="auditor">Auditor</option>
                            {ctx.role === 'owner' && <option value="admin">Admin</option>}
                          </select>
                        ) : (ROLE_NAME[m.role as Role] ?? m.role)}
                      </td>
                      <td><Chip value={m.status} /></td>
                      {canInvite && (
                        <td className="wk-align-right">
                          {canEditRole && draft !== m.role && (
                            <button className="wk-btn wk-small" disabled={roleBusy === m.id} onClick={() => void changeRole(m)}>
                              {roleBusy === m.id ? 'Updating…' : 'Update role'}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  )
                })}
                {mem.data.invitations.map((m: Row) => (
                  <tr key={m.id || 'i' + m.email}>
                    <td>{m.email}</td>
                    <td>{ROLE_NAME[m.role as Role] ?? m.role}</td>
                    <td><InviteBadge status="invited" sentAt={m.invite_sent_at} sentVia={m.invite_sent_via} /></td>
                    {canInvite && (
                      <td className="wk-align-right">
                        {m.id && (
                          <div className="wk-btn-row">
                            <button className="wk-btn wk-ghost wk-small" disabled={linkBusy === m.id} onClick={() => setResendPicker({ kind: 'member', targetId: m.id, email: m.email, role: m.role })}>
                              <Link2 size={13} /> {linkBusy === m.id ? 'Sending…' : 'Resend'}
                            </button>
                            <button className="wk-btn wk-ghost wk-small" disabled={invite.busy} onClick={() => void invite.run('revokeInvitation', { invitationId: m.id }, 'Invitation revoked')}>
                              Revoke
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  )
}

/* ---------------- Devices (Fraud Alerts + Biometric Reset Requests + Bound Devices) ---------------- */
function Devices({ ctx }: { ctx: Ctx }) {
  const { data, error, loading, reload } = useLoad<Row[]>(ctx, 'devices')
  const alerts = useLoad<Row[]>(ctx, 'sharedDeviceAlerts')
  const resets = useLoad<Row[]>(ctx, 'biometricResetRequests')
  const act = useAction(ctx, () => { clearOrgCache(ctx.organizationId); void reload(); void alerts.reload(); void resets.reload() })
  const [reason, setReason] = useState<Record<string, string>>({})
  const canRevoke = MANAGE_PEOPLE.includes(ctx.role)

  return (
    <>
      {alerts.data && alerts.data.length > 0 && (
        <Card title="Shared device fraud alerts">
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Time</th><th>Blocked employee</th><th>Phone previously used by</th></tr></thead>
              <tbody>
                {alerts.data.map(a => (
                  <tr key={a.id}>
                    <td className="mono">{fmt(a.at)}</td>
                    <td>{a.employee_name || 'Employee'}<small className="mono">{a.employee_number}</small></td>
                    <td><span className="wk-chip wk-bad">{a.previous_employee_name || 'Another worker'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {canRevoke && resets.data && resets.data.filter(r => r.status === 'pending').length > 0 && (
        <Card title="Biometric reset requests">
          <Msg msg={act.msg} />
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Employee</th><th>Type</th><th>Reason</th><th>Requested</th><th /></tr></thead>
              <tbody>
                {resets.data.filter(r => r.status === 'pending').map(r => (
                  <tr key={r.id}>
                    <td>{r.employee_name}<small className="mono">{r.employee_number}</small></td>
                    <td><span className="wk-chip wk-warn">{r.kind}</span></td>
                    <td>{r.reason}</td>
                    <td className="mono">{fmt(r.created_at)}</td>
                    <td className="wk-align-right">
                      <div className="wk-btn-row">
                        <button className="wk-btn wk-small" disabled={act.busy} onClick={() => void act.run('decideBiometricReset', { requestId: r.id, approve: true, note: 'Approved by admin' }, 'Reset approved — employee can re-enroll')}>
                          Approve reset
                        </button>
                        <button className="wk-btn wk-ghost wk-small" disabled={act.busy} onClick={() => void act.run('decideBiometricReset', { requestId: r.id, approve: false, note: 'Declined by admin' }, 'Request declined')}>
                          Decline
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card title="Bound devices">
        <State loading={loading} error={error} />
        <Msg msg={act.msg} />
        {data && (data.length ? (
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Employee</th><th>Platform</th><th>Integrity</th><th>Last seen</th><th>Status</th>{canRevoke && <th />}</tr></thead>
              <tbody>
                {data.map(d => (
                  <tr key={d.id}>
                    <td>{d.employee}<small className="mono">{d.employee_number}</small></td>
                    <td>{d.platform}</td>
                    <td><Chip value={d.integrity} /></td>
                    <td className="mono">{fmt(d.last_seen_at)}</td>
                    <td><Chip value={d.status} /></td>
                    {canRevoke && (
                      <td className="wk-decide">
                        {d.status === 'active' && (
                          <>
                            <input
                              aria-label="Revoke reason"
                              placeholder="Reason"
                              value={reason[d.id] ?? ''}
                              onChange={e => setReason({ ...reason, [d.id]: e.target.value })}
                            />
                            <button
                              className="wk-btn wk-ghost wk-small"
                              disabled={act.busy || (reason[d.id] ?? '').trim().length < 3}
                              onClick={() => void act.run('revokeDevice', { deviceId: d.id, reason: reason[d.id] }, 'Device revoked')}
                            >
                              Revoke
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty text="No devices bound yet" />)}
      </Card>
    </>
  )
}

/* ---------------- Sites ---------------- */
function Sites({ ctx }: { ctx: Ctx }) {
  const { data, error, loading, reload } = useLoad<Row[]>(ctx, 'sites')
  const defSched = useLoad<Row | null>(ctx, 'defaultSchedule')
  const overview = useLoad(ctx, 'overview')
  const act = useAction(ctx, () => {
    clearOrgCache(ctx.organizationId)
    void reload()
    void defSched.reload()
  })
  const canManage = MANAGE_PEOPLE.includes(ctx.role)
  const [editingSiteId, setEditingSiteId] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [f, setF] = useState({ name: '', address: '', latitude: '', longitude: '', radius: '100', accuracyLimit: '50' })
  const [locationSource, setLocationSource] = useState<LocationSource>('manual_pin')
  const [sourceAccuracyM, setSourceAccuracyM] = useState<number | null>(null)
  const [adminVerified, setAdminVerified] = useState(false)
  const [addressEditedByUser, setAddressEditedByUser] = useState(false)
  const [makeDefault, setMakeDefault] = useState(true)
  const [localMsg, setLocalMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const currentDefaultId = defSched.data?.site_id || ''
  const showForm = canManage && (formOpen || Boolean(editingSiteId) || (data != null && data.length === 0))

  const resetForm = () => {
    setEditingSiteId(null)
    setFormOpen(false)
    setF({ name: '', address: '', latitude: '', longitude: '', radius: '100', accuracyLimit: '50' })
    setLocationSource('manual_pin')
    setSourceAccuracyM(null)
    setAdminVerified(false)
    setAddressEditedByUser(false)
  }

  const beginEditSite = (s: Row) => {
    setFormOpen(true)
    setEditingSiteId(String(s.id))
    setF({
      name: String(s.name ?? ''),
      address: String(s.address ?? ''),
      latitude: s.latitude != null ? Number(s.latitude).toFixed(6) : '',
      longitude: s.longitude != null ? Number(s.longitude).toFixed(6) : '',
      radius: String(s.radius_m ?? 100),
      accuracyLimit: String(s.accuracy_limit_m ?? 50),
    })
    const src = typeof s.location_source === 'string' && s.location_source in LOCATION_SOURCE_LABEL
      ? (s.location_source as LocationSource)
      : 'manual_pin'
    setLocationSource(src)
    setSourceAccuracyM(s.source_accuracy_m != null ? Number(s.source_accuracy_m) : null)
    setAdminVerified(false)
    setAddressEditedByUser(Boolean(s.address))
    setMakeDefault(s.id === currentDefaultId)
    setLocalMsg(null)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const linkAsDefault = async (siteId: string) => {
    const s = defSched.data
    await act.run(
      'saveDefaultSchedule',
      {
        enabled: s?.enabled !== false,
        name: s?.name || 'Standard hours',
        siteId,
        start: s?.start || '08:00',
        end: s?.end || '17:00',
        workDays: Array.isArray(s?.work_days) && s.work_days.length ? s.work_days : [1, 2, 3, 4, 5],
        grace: typeof s?.grace === 'number' ? s.grace : 10,
      },
      'Default site updated — GPS geofencing is now active',
    )
  }

  const latNum = Number(f.latitude)
  const lngNum = Number(f.longitude)
  const coordsValid = f.latitude.trim() !== '' && f.longitude.trim() !== '' && isValidCoordinatePair(latNum, lngNum)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setLocalMsg(null)
    if (!coordsValid) {
      setLocalMsg({ ok: false, text: 'Enter valid latitude (-90 to 90) and longitude (-180 to 180) coordinates.' })
      return
    }
    if (!adminVerified) {
      setLocalMsg({ ok: false, text: 'Check the confirmation box after verifying that the pin sits on your workplace building.' })
      return
    }
    try {
      const payload = {
        name: f.name,
        address: f.address || null,
        latitude: latNum,
        longitude: lngNum,
        radius: Number(f.radius),
        accuracyLimit: Number(f.accuracyLimit),
        locationSource,
        sourceAccuracyM: (locationSource === 'device_gps' || locationSource === 'phone_handoff') ? sourceAccuracyM : null,
        adminVerified: true,
      }
      if (editingSiteId) {
        await api(ctx, 'updateSiteLocation', { siteId: editingSiteId, ...payload })
        if (makeDefault) {
          await linkAsDefault(editingSiteId)
        } else {
          clearOrgCache(ctx.organizationId)
          await reload()
          setLocalMsg({ ok: true, text: 'Workplace site coordinates updated and verified.' })
        }
      } else {
        const created = await api<{ id?: string } | string>(ctx, 'createSite', payload)
        const createdId = typeof created === 'string' ? created : created?.id
        if (makeDefault && createdId) {
          await linkAsDefault(createdId)
        } else {
          clearOrgCache(ctx.organizationId)
          await reload()
          setLocalMsg({ ok: true, text: 'Site verified and added.' })
        }
      }
      resetForm()
    } catch (err) {
      setLocalMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not save site. Check coordinates and try again.' })
    }
  }

  return (
    <>
      {showForm && (
        <Card
          title={editingSiteId ? 'Edit site' : 'Add site'}
          action={data && data.length > 0 ? (
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={resetForm}>
              Cancel
            </button>
          ) : undefined}
        >
          <form className="wk-form" onSubmit={e => void submit(e)}>
            <Suspense fallback={<SkeletonRows rows={4} />}>
              <SiteMapPicker
                token={ctx.token}
                organizationId={ctx.organizationId}
                latitude={f.latitude}
                longitude={f.longitude}
                radius={Number(f.radius) || 100}
                address={f.address}
                locationSource={locationSource}
                sourceAccuracyM={sourceAccuracyM}
                timezone={overview.data?.organization?.timezone || 'Africa/Lagos'}
                onPick={({ lat, lng, source, accuracyM }) => {
                  setF(prev => ({
                    ...prev,
                    latitude: lat.toFixed(6),
                    longitude: lng.toFixed(6),
                    ...(addressEditedByUser ? {} : { address: '' }),
                  }))
                  setLocationSource(source)
                  setSourceAccuracyM(accuracyM)
                  setAdminVerified(false)
                }}
                onAddressSuggestion={suggested => {
                  // Reverse geocoding enriches the address label ONLY when the admin has not typed a custom address.
                  setF(prev => (addressEditedByUser ? prev : { ...prev, address: suggested.slice(0, 200) }))
                }}
              />
            </Suspense>

            <Field label="Site name"><input required value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Main office" /></Field>
            <Field label="Address label">
              <input
                value={f.address}
                onChange={e => {
                  setAddressEditedByUser(e.target.value.trim().length > 0)
                  setF({ ...f, address: e.target.value })
                }}
                placeholder="Optional display address"
              />
            </Field>

            <div className="wk-field" style={{ gridColumn: '1 / -1' }}>
              <span>Geofence radius</span>
              <div className="radius-pills">
                {([[50, '50 m'], [100, '100 m'], [150, '150 m'], [250, '250 m']] as const).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={`radius-pill ${Number(f.radius) === val ? 'on' : ''}`}
                    onClick={() => setF({ ...f, radius: String(val) })}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <details className="coords-details" style={{ gridColumn: '1 / -1' }}>
              <summary>Advanced</summary>
              <div className="wk-form" style={{ marginTop: 10 }}>
                <Field label="Latitude">
                  <input
                    required
                    inputMode="decimal"
                    value={f.latitude}
                    onChange={e => {
                      setF({ ...f, latitude: e.target.value })
                      setLocationSource('manual_pin')
                      setSourceAccuracyM(null)
                      setAdminVerified(false)
                    }}
                    placeholder="7.377500"
                  />
                </Field>
                <Field label="Longitude">
                  <input
                    required
                    inputMode="decimal"
                    value={f.longitude}
                    onChange={e => {
                      setF({ ...f, longitude: e.target.value })
                      setLocationSource('manual_pin')
                      setSourceAccuracyM(null)
                      setAdminVerified(false)
                    }}
                    placeholder="3.947000"
                  />
                </Field>
                <Field label="Radius (m)"><input required type="number" min={25} max={5000} value={f.radius} onChange={e => setF({ ...f, radius: e.target.value })} /></Field>
                <Field label="Max GPS error (m)"><input required type="number" min={5} max={500} value={f.accuracyLimit} onChange={e => setF({ ...f, accuracyLimit: e.target.value })} /></Field>
              </div>
            </details>

            {coordsValid && (
              <div className="site-verify-box" style={{ gridColumn: '1 / -1' }}>
                <div className="site-verify-grid">
                  <div>
                    <span>Coordinates</span>
                    <b className="mono">{latNum.toFixed(6)}, {lngNum.toFixed(6)}</b>
                  </div>
                  <div>
                    <span>Source</span>
                    <b>{LOCATION_SOURCE_LABEL[locationSource]}</b>
                  </div>
                  <div>
                    <span>GPS uncertainty</span>
                    <b>
                      {(locationSource === 'device_gps' || locationSource === 'phone_handoff') && sourceAccuracyM != null
                        ? formatAccuracy(sourceAccuracyM)
                        : 'Not GPS'}
                    </b>
                  </div>
                  <div>
                    <span>Geofence</span>
                    <b className="mono">{f.radius} m · ±{f.accuracyLimit} m limit</b>
                  </div>
                </div>
                <label className="bio-consent">
                  <input type="checkbox" checked={adminVerified} onChange={e => setAdminVerified(e.target.checked)} />
                  <span>Confirmed on workplace building</span>
                </label>
              </div>
            )}

            <label className="bio-consent" style={{ gridColumn: '1 / -1' }}>
              <input type="checkbox" checked={makeDefault} onChange={e => setMakeDefault(e.target.checked)} />
              <span>Set as default site</span>
            </label>
            <div className="wk-actions">
              <button className="wk-btn" disabled={act.busy || !coordsValid || !adminVerified}>
                {editingSiteId ? 'Update site' : 'Save site'}
              </button>
            </div>
          </form>
          <Msg msg={localMsg ?? act.msg} />
        </Card>
      )}
      <Card
        title="Sites"
        action={canManage && !showForm ? (
          <button type="button" className="wk-btn wk-small" onClick={() => { resetForm(); setFormOpen(true); setMakeDefault(!data?.length) }}>
            + Add site
          </button>
        ) : undefined}
      >
        <State loading={loading} error={error} />
        {data && (data.length ? (
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Name</th><th>Coordinates &amp; source</th><th>Address</th><th>Fence</th><th>GPS limit</th><th>Status</th>{canManage && <th />}</tr></thead>
              <tbody>
                {data.map(s => {
                  const isDefault = s.id === currentDefaultId
                  const srcKey = typeof s.location_source === 'string' && s.location_source in LOCATION_SOURCE_LABEL
                    ? (s.location_source as LocationSource)
                    : 'manual_pin'
                  return (
                    <tr key={s.id}>
                      <td>
                        {s.name}
                        {isDefault && <span className="wk-chip wk-ok" style={{ marginLeft: 8 }}>Default</span>}
                      </td>
                      <td>
                        {s.latitude != null && s.longitude != null ? (
                          <div style={{ display: 'grid', gap: 2 }}>
                            <span className="mono" style={{ fontSize: 12 }}>{Number(s.latitude).toFixed(6)}, {Number(s.longitude).toFixed(6)}</span>
                            <small style={{ color: 'var(--ink-muted)', fontSize: 11.5 }}>
                              {LOCATION_SOURCE_LABEL[srcKey]}
                              {s.source_accuracy_m != null ? ` (${formatAccuracy(Number(s.source_accuracy_m))})` : ''}
                              {s.admin_verified ? ' · Verified' : ''}
                            </small>
                          </div>
                        ) : 'Not set'}
                      </td>
                      <td>{s.address ?? ''}</td>
                      <td className="mono">{s.radius_m ? `${s.radius_m} m` : s.polygon ? 'Polygon' : 'Not set'}</td>
                      <td className="mono">±{s.accuracy_limit_m} m</td>
                      <td><Chip value={s.status} /></td>
                      {canManage && (
                        <td className="wk-align-right">
                          <div className="wk-btn-row">
                            <button
                              className="wk-btn wk-ghost wk-small"
                              disabled={act.busy}
                              onClick={() => beginEditSite(s)}
                            >
                              Edit location
                            </button>
                            {s.status === 'active' && !isDefault && (
                              <button
                                className="wk-btn wk-ghost wk-small"
                                disabled={act.busy}
                                onClick={() => void linkAsDefault(s.id)}
                              >
                                Set as default
                              </button>
                            )}
                            <button
                              className="wk-btn wk-ghost wk-small"
                              disabled={act.busy}
                              onClick={() => void act.run('toggleSiteStatus', { siteId: s.id, status: s.status === 'active' ? 'inactive' : 'active' }, 'Site updated')}
                            >
                              {s.status === 'active' ? 'Disable' : 'Enable'}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : <Empty text="No sites yet" />)}
      </Card>
    </>
  )
}

/* ---------------- Roster ---------------- */
const DAY_LABELS: [number, string][] = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']]
const PRESETS: [string, string, string][] = [
  ['8–4 pm', '08:00', '16:00'],
  ['8–5 pm', '08:00', '17:00'],
  ['9–5 pm', '09:00', '17:00'],
  ['8–2 pm', '08:00', '14:00'],
]

function CheckinSecurityCard({ ctx }: { ctx: Ctx }) {
  const policy = useLoad<{ proof_policy: 'off' | 'any' | 'biometric'; require_site_geofence: boolean; block_shared_browser: boolean; has_default_site: boolean }>(ctx, 'checkinPolicy')
  const save = useAction(ctx, () => void policy.reload())
  const [proof, setProof] = useState<'off' | 'any' | 'biometric'>('any')
  const [reqSite, setReqSite] = useState(false)
  const [blockShared, setBlockShared] = useState(true)

  useEffect(() => {
    if (!policy.data) return
    setProof(policy.data.proof_policy || 'any')
    setReqSite(policy.data.require_site_geofence === true)
    setBlockShared(policy.data.block_shared_browser !== false)
  }, [policy.data])

  return (
    <Card title="Check-in rules">
      <form
        className="wk-form"
        onSubmit={e => {
          e.preventDefault()
          void save.run('saveCheckinPolicy', { proofPolicy: proof, requireSiteGeofence: reqSite, blockSharedBrowser: blockShared }, 'Saved')
        }}
      >
        <Field label="Proof">
          <CustomSelect
            value={proof}
            onChange={v => setProof(v as 'off' | 'any' | 'biometric')}
            ariaLabel="Proof required"
            options={[
              { value: 'any', label: 'Live face or device passkey' },
              { value: 'biometric', label: 'Device passkey only' },
              { value: 'off', label: 'Optional' },
            ]}
          />
        </Field>
        <label className="bio-consent" style={{ gridColumn: '1 / -1' }}>
          <input type="checkbox" checked={blockShared} onChange={e => setBlockShared(e.target.checked)} />
          <span>Block shared phones (flags &amp; blocks same device across two employees)</span>
        </label>
        <label className="bio-consent" style={{ gridColumn: '1 / -1' }}>
          <input type="checkbox" checked={reqSite} onChange={e => setReqSite(e.target.checked)} />
          <span>Block clock-in without default site{policy.data && !policy.data.has_default_site ? ' (none set)' : ''}</span>
        </label>
        <div className="wk-actions">
          <button className="wk-btn" disabled={save.busy}>Save rules</button>
        </div>
      </form>
      <Msg msg={save.msg} />
    </Card>
  )
}

function Roster({ ctx }: { ctx: Ctx }) {
  const canShift = MANAGE_PEOPLE.includes(ctx.role)
  const canAssign = APPROVERS.includes(ctx.role)
  const [from] = useState(todayIso())
  const defSched = useLoad<Row | null>(ctx, 'defaultSchedule')
  const shifts = useLoad<Row[]>(ctx, 'shifts')
  const asg = useLoad<Row[]>(ctx, 'assignments', { from, days: 7 })
  const emp = useLoad<Row[]>(ctx, 'employees')
  const sites = useLoad<Row[]>(ctx, 'sites')
  const saveDef = useAction(ctx, () => void defSched.reload())
  const mkShift = useAction(ctx, () => void shifts.reload())
  const assign = useAction(ctx, () => void asg.reload())
  const [d, setD] = useState({ enabled: true, name: 'Standard hours', siteId: '', start: '08:00', end: '16:00', workDays: [1, 2, 3, 4, 5], grace: '15' })
  const [s, setS] = useState({ name: '', start: '08:00', end: '16:00', grace: '10' })
  const [a, setA] = useState({ employeeId: '', siteId: '', shiftId: '', date: todayIso() })
  const [rot, setRot] = useState({
    siteId: '',
    startDate: todayIso(),
    weeks: '4',
    workDays: [1, 2, 3, 4, 5],
    employeeIds: [] as string[],
    shiftIds: [] as string[],
    stagger: true,
  })
  const genRot = useAction(ctx, () => void asg.reload())

  const toggleRotList = (key: 'employeeIds' | 'shiftIds', id: string) => {
    setRot(prev => ({
      ...prev,
      [key]: prev[key].includes(id) ? prev[key].filter(x => x !== id) : [...prev[key], id],
    }))
  }
  const toggleRotDay = (day: number) => {
    setRot(prev => ({
      ...prev,
      workDays: prev.workDays.includes(day) ? prev.workDays.filter(x => x !== day) : [...prev.workDays, day].sort((x, y) => x - y),
    }))
  }

  useEffect(() => {
    if (defSched.data) {
      setD({
        enabled: defSched.data.enabled !== false,
        name: defSched.data.name || 'Standard hours',
        siteId: defSched.data.site_id || '',
        start: defSched.data.start || '08:00',
        end: defSched.data.end || '16:00',
        workDays: Array.isArray(defSched.data.work_days) ? defSched.data.work_days : [1, 2, 3, 4, 5],
        grace: String(defSched.data.grace ?? 15),
      })
    }
  }, [defSched.data])

  const toggleDay = (day: number) => {
    setD(prev => ({
      ...prev,
      workDays: prev.workDays.includes(day)
        ? prev.workDays.filter(x => x !== day)
        : [...prev.workDays, day].sort((x, y) => x - y),
    }))
  }

  return (
    <>
      {canShift && (
        <Card
          title="Default hours"
          action={
            <label className="wk-toggle">
              <input type="checkbox" checked={d.enabled} onChange={e => setD({ ...d, enabled: e.target.checked })} />
              <span>{d.enabled ? 'Active' : 'Off'}</span>
            </label>
          }
        >
          <div className="preset-row">
            {PRESETS.map(([label, st, en]) => (
              <button
                key={label}
                type="button"
                className={`preset-chip ${d.start === st && d.end === en ? 'on' : ''}`}
                onClick={() => setD({ ...d, start: st, end: en })}
              >
                {label}
              </button>
            ))}
          </div>
          <form
            className="wk-form"
            style={{ marginTop: 14 }}
            onSubmit={e => {
              e.preventDefault()
              void saveDef.run(
                'saveDefaultSchedule',
                {
                  enabled: d.enabled,
                  name: d.name,
                  siteId: d.siteId || null,
                  start: d.start,
                  end: d.end,
                  workDays: d.workDays,
                  grace: Number(d.grace),
                },
                'Default schedule saved',
              )
            }}
          >
            <Field label="Default site">
              <CustomSelect
                value={d.siteId}
                onChange={siteId => setD({ ...d, siteId })}
                ariaLabel="Default site"
                placeholder="Any active site"
                options={[
                  { value: '', label: 'Any active site' },
                  ...(sites.data ?? []).filter(x => x.status === 'active').map(x => ({ value: x.id, label: x.name, meta: x.address || undefined })),
                ]}
              />
            </Field>
            <Field label="Start time"><input required type="time" value={d.start} onChange={e => setD({ ...d, start: e.target.value })} /></Field>
            <Field label="Closing time"><input required type="time" value={d.end} onChange={e => setD({ ...d, end: e.target.value })} /></Field>
            <Field label="Grace (min)"><input required type="number" min={0} max={240} value={d.grace} onChange={e => setD({ ...d, grace: e.target.value })} /></Field>
            <div className="wk-actions day-chips-wrap">
              <div className="day-chips" role="group" aria-label="Working days">
                {DAY_LABELS.map(([num, label]) => (
                  <button
                    key={num}
                    type="button"
                    className={`day-chip ${d.workDays.includes(num) ? 'on' : ''}`}
                    onClick={() => toggleDay(num)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button className="wk-btn" disabled={saveDef.busy || d.workDays.length === 0}>Save schedule</button>
            </div>
          </form>
          <Msg msg={saveDef.msg} />
        </Card>
      )}
      {canShift && <CheckinSecurityCard ctx={ctx} />}
      {canShift && (
        <Card title="Custom shift template (optional)">
          <form className="wk-form wk-inline" onSubmit={e => { e.preventDefault(); void mkShift.run('createShift', { name: s.name, start: s.start, end: s.end, grace: Number(s.grace) }, 'Shift created').then(ok => ok && setS({ ...s, name: '' })) }}>
            <Field label="Name"><input required value={s.name} onChange={e => setS({ ...s, name: e.target.value })} placeholder="Morning" /></Field>
            <Field label="Start"><input required type="time" value={s.start} onChange={e => setS({ ...s, start: e.target.value })} /></Field>
            <Field label="End"><input required type="time" value={s.end} onChange={e => setS({ ...s, end: e.target.value })} /></Field>
            <Field label="Grace (min)"><input required type="number" min={0} max={240} value={s.grace} onChange={e => setS({ ...s, grace: e.target.value })} /></Field>
            <button className="wk-btn" disabled={mkShift.busy}>Create</button>
          </form>
          <Msg msg={mkShift.msg} />
        </Card>
      )}
      {canAssign && (
        <Card title="Auto-rotate shifts">
          <form
            className="wk-form"
            onSubmit={e => {
              e.preventDefault()
              void genRot.run(
                'generateRoster',
                {
                  employeeIds: rot.employeeIds,
                  siteId: rot.siteId,
                  shiftIds: rot.shiftIds,
                  startDate: rot.startDate,
                  weeks: Number(rot.weeks),
                  workDays: rot.workDays,
                  stagger: rot.stagger,
                },
                'Rotating roster generated',
              )
            }}
          >
            <Field label="Site">
              <CustomSelect
                value={rot.siteId}
                onChange={siteId => setRot({ ...rot, siteId })}
                ariaLabel="Rotation site"
                placeholder="Select site"
                options={(sites.data ?? []).filter(x => x.status === 'active').map(x => ({ value: x.id, label: x.name }))}
              />
            </Field>
            <Field label="Start date"><input required type="date" value={rot.startDate} onChange={e => setRot({ ...rot, startDate: e.target.value })} /></Field>
            <Field label="Weeks ahead">
              <CustomSelect
                value={rot.weeks}
                onChange={weeks => setRot({ ...rot, weeks })}
                ariaLabel="Weeks ahead"
                options={[
                  { value: '2', label: '2 weeks' },
                  { value: '4', label: '4 weeks' },
                  { value: '8', label: '8 weeks' },
                  { value: '12', label: '12 weeks' },
                ]}
              />
            </Field>
            <div className="wk-actions" style={{ display: 'grid', gap: 12 }}>
              <div>
                <span className="wk-field-label">Shift rotation order (pick 2+ to rotate weekly)</span>
                <div className="day-chips" style={{ marginTop: 6 }}>
                  {(shifts.data ?? []).map(sh => {
                    const orderIdx = rot.shiftIds.indexOf(sh.id)
                    return (
                      <button
                        key={sh.id}
                        type="button"
                        className={`day-chip ${orderIdx >= 0 ? 'on' : ''}`}
                        onClick={() => toggleRotList('shiftIds', sh.id)}
                      >
                        {orderIdx >= 0 ? `${orderIdx + 1}. ` : ''}{sh.name} ({sh.start}–{sh.end})
                      </button>
                    )
                  })}
                  {(shifts.data ?? []).length === 0 && <span className="wk-hint">Create shifts above first</span>}
                </div>
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span className="wk-field-label">Employees</span>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => setRot(prev => ({
                      ...prev,
                      employeeIds: (emp.data ?? []).filter(x => x.status === 'active').map(x => x.id),
                    }))}
                  >
                    Select all active
                  </button>
                </div>
                <div className="day-chips">
                  {(emp.data ?? []).filter(x => x.status === 'active').map(x => (
                    <button
                      key={x.id}
                      type="button"
                      className={`day-chip ${rot.employeeIds.includes(x.id) ? 'on' : ''}`}
                      onClick={() => toggleRotList('employeeIds', x.id)}
                    >
                      {x.name}
                    </button>
                  ))}
                  {(emp.data ?? []).filter(x => x.status === 'active').length === 0 && <span className="wk-hint">No active employees yet</span>}
                </div>
              </div>
              <div className="day-chips-wrap">
                <div className="day-chips">
                  {DAY_LABELS.map(([num, label]) => (
                    <button key={num} type="button" className={`day-chip ${rot.workDays.includes(num) ? 'on' : ''}`} onClick={() => toggleRotDay(num)}>
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  className="wk-btn"
                  disabled={genRot.busy || !rot.siteId || rot.employeeIds.length === 0 || rot.shiftIds.length === 0}
                >
                  {genRot.busy ? <LoaderCircle size={15} className="spin" /> : null} Generate rotating roster
                </button>
              </div>
            </div>
          </form>
          <Msg msg={genRot.msg} />
        </Card>
      )}
      {canAssign && (
        <Card title="Assign single shift (override)">
          <form className="wk-form wk-inline" onSubmit={e => { e.preventDefault(); void assign.run('assignShift', a, 'Shift assigned') }}>
            <Field label="Employee">
              <CustomSelect
                value={a.employeeId}
                onChange={employeeId => setA({ ...a, employeeId })}
                ariaLabel="Employee"
                placeholder="Select employee"
                options={(emp.data ?? []).filter(x => x.status === 'active').map(x => ({ value: x.id, label: x.name, meta: x.employee_number }))}
              />
            </Field>
            <Field label="Site">
              <CustomSelect
                value={a.siteId}
                onChange={siteId => setA({ ...a, siteId })}
                ariaLabel="Site"
                placeholder="Select site"
                options={(sites.data ?? []).filter(x => x.status === 'active').map(x => ({ value: x.id, label: x.name, meta: x.address || undefined }))}
              />
            </Field>
            <Field label="Shift">
              <CustomSelect
                value={a.shiftId}
                onChange={shiftId => setA({ ...a, shiftId })}
                ariaLabel="Shift"
                placeholder="Select shift"
                options={(shifts.data ?? []).map(x => ({ value: x.id, label: x.name, meta: `${x.start}–${x.end}` }))}
              />
            </Field>
            <Field label="Date"><input required type="date" value={a.date} onChange={e => setA({ ...a, date: e.target.value })} /></Field>
            <button className="wk-btn" disabled={assign.busy || !a.employeeId || !a.siteId || !a.shiftId}>Assign</button>
          </form>
          <Msg msg={assign.msg} />
        </Card>
      )}
      <Card title="Next 7 days">
        <State loading={asg.loading} error={asg.error} />
        {asg.data && (asg.data.length ? (
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Date</th><th>Employee</th><th>Site</th><th>Shift</th></tr></thead>
              <tbody>
                {asg.data.map(r => (
                  <tr key={r.id}>
                    <td className="mono">{r.date}</td>
                    <td>{r.employee}</td>
                    <td>{r.site}</td>
                    <td>{r.shift} <span className="mono">{r.start}–{r.end}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty text="No shifts assigned" />)}
      </Card>
    </>
  )
}

/* ---------------- Attendance & Review ---------------- */
function formatLateDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h}h ${rem}m` : `${h}h`
}

function LateReport({ ctx }: { ctx: Ctx }) {
  const [period, setPeriod] = useState<'daily' | 'monthly' | 'quarterly' | 'custom'>('daily')
  const [from, setFrom] = useState(todayIso())
  const [to, setTo] = useState(todayIso())
  const params = period === 'custom' ? { period, from, to } : { period }
  const { data, error, loading } = useLoad<{
    period: string
    from_date: string
    to_date: string
    summary: { total_clock_ins: number; total_late_events: number; on_time_clock_ins: number; late_employees: number; total_late_minutes: number }
    employees: Array<{ employee_id: string; employee_number: string; employee_name: string; department?: string | null; late_count: number; total_late_minutes: number; avg_late_minutes: number; last_late_at: string }>
    events: Array<{ id: string; date: string; employee_number: string; name: string; department?: string | null; recorded_at: string; late_minutes: number; status: string }>
  }>(ctx, 'latenessReport', params)

  const s = data?.summary
  const onTimeRate = s && s.total_clock_ins > 0 ? Math.round((s.on_time_clock_ins / s.total_clock_ins) * 100) : null

  const exportCsv = () => {
    if (!data?.employees?.length) return
    downloadCsv(
      `registafy-late-report-${period}-${data.from_date}-to-${data.to_date}.csv`,
      ['Employee ID', 'Name', 'Department', 'Late count', 'Total late (min)', 'Avg late (min)', 'Last late'],
      data.employees.map(e => [e.employee_number, e.employee_name, e.department ?? '', e.late_count, e.total_late_minutes, e.avg_late_minutes, e.last_late_at]),
    )
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <Card
        title="Late arrivals"
        action={data?.employees?.length ? (
          <button type="button" className="wk-btn wk-ghost wk-small" onClick={exportCsv}>
            <Download size={14} /> Export CSV
          </button>
        ) : undefined}
      >
        <div className="wk-seg-tabs" role="tablist" aria-label="Report period">
          {([['daily', 'Daily'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['custom', 'Custom']] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={period === id} className={period === id ? 'on' : ''} onClick={() => setPeriod(id)}>
              {label}
            </button>
          ))}
        </div>

        {period === 'custom' && (
          <div className="wk-form wk-inline" style={{ marginTop: 12 }}>
            <Field label="From"><input type="date" value={from} onChange={e => setFrom(e.target.value)} /></Field>
            <Field label="To"><input type="date" value={to} onChange={e => setTo(e.target.value)} /></Field>
          </div>
        )}

        {data && (
          <p className="wk-hint" style={{ marginTop: 10 }}>
            Showing <b className="mono">{data.from_date}</b>{data.to_date !== data.from_date ? <> to <b className="mono">{data.to_date}</b></> : null}
          </p>
        )}

        <State loading={loading} error={error} />

        {s && (
          <div className="wk-tiles" style={{ marginTop: 12 }}>
            <div className="wk-tile"><span>Late clock-ins</span><b>{s.total_late_events}</b></div>
            <div className="wk-tile"><span>Late staff</span><b>{s.late_employees}</b></div>
            <div className="wk-tile"><span>Total late time</span><b>{formatLateDuration(s.total_late_minutes)}</b></div>
            <div className="wk-tile"><span>On-time rate</span><b>{onTimeRate === null ? '—' : `${onTimeRate}%`}</b></div>
          </div>
        )}
      </Card>

      {data && (
        <Card title="Staff ranked by late arrivals">
          {data.employees.length ? (
            <div className="wk-scroll">
              <table className="wk-table">
                <thead>
                  <tr><th>ID</th><th>Employee</th><th>Department</th><th>Times late</th><th>Total late</th><th>Average</th><th>Last late</th></tr>
                </thead>
                <tbody>
                  {data.employees.map(e => (
                    <tr key={e.employee_id}>
                      <td className="mono">{e.employee_number}</td>
                      <td>{e.employee_name}</td>
                      <td>{e.department ?? ''}</td>
                      <td><span className="wk-chip wk-warn">{e.late_count}</span></td>
                      <td className="mono">{formatLateDuration(e.total_late_minutes)}</td>
                      <td className="mono">{formatLateDuration(e.avg_late_minutes)}</td>
                      <td className="mono">{fmt(e.last_late_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty text="No late arrivals in this period" />}
        </Card>
      )}

      {data && data.events.length > 0 && (
        <Card title="Recent late clock-ins">
          <div className="wk-scroll">
            <table className="wk-table">
              <thead><tr><th>Date</th><th>Clocked in</th><th>Employee</th><th>Late by</th><th>Status</th></tr></thead>
              <tbody>
                {data.events.map(ev => (
                  <tr key={ev.id}>
                    <td className="mono">{ev.date}</td>
                    <td className="mono">{fmt(ev.recorded_at)}</td>
                    <td>{ev.name}<small className="mono">{ev.employee_number}</small></td>
                    <td><span className="wk-chip wk-warn">+{formatLateDuration(ev.late_minutes)}</span></td>
                    <td><Chip value={ev.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  )
}

function Attendance({ ctx, onlyReview }: { ctx: Ctx; onlyReview: boolean }) {
  const [view, setView] = useState<'log' | 'late'>('log')
  const { data, error, loading, reload } = useLoad<Row[]>(ctx, 'attendance', { limit: 100, onlyReview })
  const act = useAction(ctx, () => void reload())
  const [reason, setReason] = useState<Record<string, string>>({})
  const canReview = APPROVERS.includes(ctx.role)

  const exportCsv = () => {
    if (!data?.length) return
    downloadCsv(
      `registafy-attendance-${todayIso()}.csv`,
      ['Time', 'Employee', 'Employee ID', 'Event', 'Status', 'Late (min)', 'Biometric Verified', 'Notes'],
      data.map(r => [r.at, r.employee, r.employee_number, r.event_type, r.status, r.late_minutes ?? 0, r.biometric_verified ? 'Yes' : 'No', reasonText(r.reason_codes).join('; ')]),
    )
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {!onlyReview && (
        <div className="wk-seg-tabs" role="tablist" aria-label="Attendance view">
          <button type="button" role="tab" aria-selected={view === 'log'} className={view === 'log' ? 'on' : ''} onClick={() => setView('log')}>
            Attendance log
          </button>
          <button type="button" role="tab" aria-selected={view === 'late'} className={view === 'late' ? 'on' : ''} onClick={() => setView('late')}>
            Late report
          </button>
        </div>
      )}

      {!onlyReview && view === 'late' ? (
        <LateReport ctx={ctx} />
      ) : (
        <Card
          title={onlyReview ? 'Review queue' : 'Attendance log'}
          action={!onlyReview && data?.length ? (
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={exportCsv}>
              <Download size={14} /> Export CSV
            </button>
          ) : undefined}
        >
          <State loading={loading} error={error} />
          <Msg msg={act.msg} />
          {data && (data.length ? (
            onlyReview ? (
              <div className="wk-review-list">
                {data.map(r => (
                  <article className="wk-review-item" key={r.id}>
                    <div className="wk-review-head">
                      <div>
                        <b>{r.employee}</b>
                        <small className="mono">{r.employee_number} · {fmt(r.at)}</small>
                      </div>
                      <div className="wk-proof-tags">
                        <span className="wk-chip wk-neutral cap">{String(r.event_type).replace(/_/g, ' ')}</span>
                        <Chip value={r.status} />
                      </div>
                    </div>
                    <div className="wk-proof-tags">
                      {r.biometric_verified && <span className="wk-chip wk-ok"><Fingerprint size={12} /> Biometric</span>}
                      {r.face_capture_sha256 && <span className="wk-chip wk-neutral"><Camera size={12} /> Photo</span>}
                      {r.distance_m ? <span className="wk-chip wk-neutral mono">{r.distance_m} m</span> : null}
                    </div>
                    <p className="wk-hint" style={{ margin: 0 }}>
                      {reasonText(r.reason_codes).join(' · ')}
                      {r.review_reason ? ` — ${r.review_reason}` : ''}
                    </p>
                    {canReview && (
                      <div className="wk-review-actions">
                        <input
                          aria-label="Decision reason"
                          placeholder="Reason (min 3 characters)"
                          value={reason[r.id] ?? ''}
                          onChange={e => setReason({ ...reason, [r.id]: e.target.value })}
                        />
                        <div className="wk-btn-row">
                          <button className="wk-btn wk-small" disabled={act.busy || (reason[r.id] ?? '').trim().length < 3} onClick={() => void act.run('reviewEvent', { eventId: r.id, decision: 'accepted', reason: reason[r.id] }, 'Accepted')}>Accept</button>
                          <button className="wk-btn wk-ghost wk-small" disabled={act.busy || (reason[r.id] ?? '').trim().length < 3} onClick={() => void act.run('reviewEvent', { eventId: r.id, decision: 'rejected', reason: reason[r.id] }, 'Rejected')}>Reject</button>
                        </div>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            ) : (
            <div className="wk-scroll">
              <table className="wk-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Employee</th>
                    <th>Event</th>
                    <th>Status</th>
                    <th>Proof</th>
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map(r => (
                    <tr key={r.id}>
                      <td className="mono">{fmt(r.at)}</td>
                      <td>{r.employee}<small className="mono">{r.employee_number}</small></td>
                      <td className="cap">{String(r.event_type).replace(/_/g, ' ')}</td>
                      <td><Chip value={r.status} /></td>
                      <td>
                        <div className="wk-proof-tags">
                          {r.biometric_verified && <span className="wk-chip wk-ok"><Fingerprint size={12} /> Verified</span>}
                          {r.face_capture_sha256 && <span className="wk-chip wk-neutral"><Camera size={12} /> Photo</span>}
                        </div>
                      </td>
                      <td>
                        {reasonText(r.reason_codes).join(' · ')}
                        {r.distance_m ? ` (${r.distance_m} m)` : ''}
                        {r.review_reason ? ` — ${r.review_reason}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )
          ) : <Empty text={onlyReview ? 'Nothing waiting for review' : 'No attendance events yet'} />)}
        </Card>
      )}
    </div>
  )
}

/* ---------------- Early leave (Employee + Organisation) ---------------- */
function formatDayDate(iso?: string): string {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  if (!y || !m || !d) return iso
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function addDaysIso(offset: number): string {
  const dt = new Date()
  dt.setUTCDate(dt.getUTCDate() + offset)
  return dt.toISOString().slice(0, 10)
}

function nextMondayIso(): string {
  const dt = new Date()
  const dow = dt.getUTCDay() // 0 = Sun, 1 = Mon, ...
  const delta = dow === 1 ? 7 : (8 - dow) % 7
  dt.setUTCDate(dt.getUTCDate() + delta)
  return dt.toISOString().slice(0, 10)
}

function EarlyLeave({ ctx }: { ctx: Ctx }) {
  const { data, error, loading, reload } = useLoad<Row[]>(ctx, 'earlyLeave')
  const [reason, setReason] = useState('')
  const [date, setDate] = useState(todayIso())
  const [leaveTime, setLeaveTime] = useState('')
  const [filter, setFilter] = useState<'all' | 'pending' | 'approved' | 'declined' | 'cancelled'>('all')
  const [why, setWhy] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const [listFeedback, setListFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const approver = APPROVERS.includes(ctx.role)

  const rows = data ?? []
  const pendingCount = rows.filter(r => r.status === 'pending').length
  const approvedCount = rows.filter(r => r.status === 'approved').length
  const declinedCount = rows.filter(r => r.status === 'declined').length
  const visible = filter === 'all' ? rows : rows.filter(r => r.status === filter)

  const submitRequest = async (e: FormEvent) => {
    e.preventDefault()
    setFeedback(null); setFormBusy(true)
    try {
      await api(ctx, 'requestEarlyLeave', {
        workDate: date,
        reason: reason.trim(),
        leaveTime: leaveTime.trim() || null,
      })
      setReason('')
      setLeaveTime('')
      setFeedback({ ok: true, text: `Request submitted for ${formatDayDate(date)}.` })
      clearOrgCache(ctx.organizationId)
      await reload()
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Could not send request.' })
    } finally {
      setFormBusy(false)
    }
  }

  const cancelRequest = async (r: Row) => {
    setBusyId(r.id); setListFeedback(null)
    try {
      await api(ctx, 'cancelEarlyLeave', { requestId: r.id })
      setListFeedback({ ok: true, text: `Cancelled request for ${formatDayDate(r.date)}.` })
      clearOrgCache(ctx.organizationId)
      await reload()
    } catch (err) {
      setListFeedback({ ok: false, text: err instanceof Error ? err.message : 'Could not cancel request.' })
    } finally {
      setBusyId(null)
    }
  }

  const decide = async (r: Row, approve: boolean) => {
    const note = (why[r.id] ?? '').trim()
    if (!approve && note.length < 3) {
      setListFeedback({ ok: false, text: `Add a short note before declining ${r.employee}'s request.` })
      return
    }
    setBusyId(r.id); setListFeedback(null)
    try {
      const out = await api<{ emailSent?: boolean }>(ctx, 'decideEarlyLeave', {
        requestId: r.id,
        approve,
        reason: note || null,
      })
      const base = approve ? `Approved ${r.employee}'s early leave` : `Declined ${r.employee}'s early leave`
      setListFeedback({ ok: true, text: out?.emailSent ? `${base} · email sent.` : `${base}.` })
      setWhy(prev => {
        const next = { ...prev }
        delete next[r.id]
        return next
      })
      clearOrgCache(ctx.organizationId)
      await reload()
    } catch (err) {
      setListFeedback({ ok: false, text: err instanceof Error ? err.message : 'Could not update request.' })
    } finally {
      setBusyId(null)
    }
  }

  const todayStr = todayIso()
  const tomorrowStr = addDaysIso(1)
  const monStr = nextMondayIso()

  return (
    <div className="el-stack">
      {ctx.role === 'employee' && (
        <Card title="Request early leave">
          <form className="el-form" onSubmit={e => void submitRequest(e)}>
            <div className="el-quick-days" role="group" aria-label="Quick date selection">
              {([[todayStr, 'Today'], [tomorrowStr, 'Tomorrow'], [monStr, 'Next Mon']] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={`radius-pill ${date === val ? 'on' : ''}`}
                  onClick={() => setDate(val)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="el-form-grid">
              <Field label={`Date (${formatDayDate(date)})`}>
                <input type="date" required value={date} onChange={e => setDate(e.target.value)} />
              </Field>
              <Field label="Leaving at (optional)">
                <input type="time" value={leaveTime} onChange={e => setLeaveTime(e.target.value)} />
              </Field>
            </div>
            <Field label={`Reason (${reason.length}/500)`}>
              <textarea
                rows={2}
                required
                minLength={3}
                maxLength={500}
                placeholder="Briefly explain why you need to leave early"
                value={reason}
                onChange={e => setReason(e.target.value)}
              />
            </Field>
            <div className="wk-actions">
              <button className="wk-btn" disabled={formBusy || reason.trim().length < 3}>
                {formBusy ? 'Sending…' : 'Send request'}
              </button>
            </div>
          </form>
          <Msg msg={feedback} />
        </Card>
      )}

      {data && (
        <div className="el-summary">
          <button type="button" className={`el-stat ${filter === 'pending' ? 'on' : ''}`} onClick={() => setFilter(filter === 'pending' ? 'all' : 'pending')}>
            <span>Pending</span>
            <b>{pendingCount}</b>
          </button>
          <button type="button" className={`el-stat el-stat-ok ${filter === 'approved' ? 'on' : ''}`} onClick={() => setFilter(filter === 'approved' ? 'all' : 'approved')}>
            <span>Approved</span>
            <b>{approvedCount}</b>
          </button>
          <button type="button" className={`el-stat el-stat-bad ${filter === 'declined' ? 'on' : ''}`} onClick={() => setFilter(filter === 'declined' ? 'all' : 'declined')}>
            <span>Declined</span>
            <b>{declinedCount}</b>
          </button>
        </div>
      )}

      <Card
        title={approver ? 'Early leave requests' : 'My requests'}
        action={data && rows.length > 0 ? (
          <div className="el-filters" role="tablist" aria-label="Filter requests">
            {(['all', 'pending', 'approved', 'declined', 'cancelled'] as const).map(tab => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={filter === tab}
                className={`el-tab ${filter === tab ? 'on' : ''}`}
                onClick={() => setFilter(tab)}
              >
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </div>
        ) : undefined}
      >
        <State loading={loading} error={error} />
        <Msg msg={listFeedback} />
        {data && (visible.length ? (
          <div className="el-list">
            {visible.map(r => {
              const isPending = r.status === 'pending'
              const isBusy = busyId === r.id
              const noteVal = why[r.id] ?? ''
              return (
                <article key={r.id} className={`el-item el-item-${r.status}`}>
                  <div className="el-item-main">
                    <div className="el-item-head">
                      <div className="el-who">
                        <b>{r.employee}</b>
                        {(r.employee_number || r.department) && (
                          <span className="el-meta">
                            {[r.employee_number, r.department].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </div>
                      <Chip value={r.status} />
                    </div>

                    <div className="el-when">
                      <span className="mono">{formatDayDate(r.date)}</span>
                      {r.leave_time && <span className="wk-chip wk-neutral mono">Leaving {r.leave_time}</span>}
                      {r.created_at && <small className="el-sent">Sent {fmt(r.created_at)}</small>}
                    </div>

                    <p className="el-reason">{r.reason}</p>

                    {r.decision_reason && (
                      <div className={`el-decision-note el-note-${r.status}`}>
                        <b>{r.status === 'approved' ? 'Approval note' : r.status === 'declined' ? 'Decline reason' : 'Note'}:</b>{' '}
                        {r.decision_reason}
                        {r.decided_at ? <small className="mono"> · {fmt(r.decided_at)}</small> : null}
                      </div>
                    )}
                    {!r.decision_reason && r.decided_at && r.status !== 'pending' && (
                      <small className="el-sent">
                        {r.status === 'approved' ? 'Approved' : r.status === 'cancelled' ? 'Cancelled' : 'Updated'} {fmt(r.decided_at)}
                      </small>
                    )}
                  </div>

                  {approver && isPending && (
                    <div className="el-item-actions">
                      <label className="wk-field">
                        <span>Manager note <small style={{ fontWeight: 400, color: 'var(--ink-muted)' }}>(optional to approve)</small></span>
                        <input
                          maxLength={500}
                          placeholder="Add a note (required to decline)"
                          value={noteVal}
                          onChange={e => setWhy(prev => ({ ...prev, [r.id]: e.target.value }))}
                        />
                      </label>
                      <div className="wk-btn-row">
                        <button
                          type="button"
                          className="wk-btn wk-small"
                          disabled={isBusy}
                          onClick={() => void decide(r, true)}
                        >
                          {isBusy ? 'Saving…' : 'Approve'}
                        </button>
                        <button
                          type="button"
                          className="wk-btn wk-ghost wk-small"
                          disabled={isBusy}
                          onClick={() => void decide(r, false)}
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  )}

                  {!approver && isPending && (
                    <div className="el-item-actions el-item-actions-end">
                      <button
                        type="button"
                        className="wk-btn wk-ghost wk-small"
                        disabled={isBusy}
                        onClick={() => void cancelRequest(r)}
                      >
                        {isBusy ? 'Cancelling…' : 'Cancel request'}
                      </button>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        ) : <Empty text={filter === 'all' ? 'No early leave requests yet' : `No ${filter} requests`} />)}
      </Card>
    </div>
  )
}

/* ---------------- Audit ---------------- */
function Audit({ ctx }: { ctx: Ctx }) {
  const { data, error, loading } = useLoad(ctx, 'audit', { limit: 100 })
  return (
    <>
      <State loading={loading} error={error} />
      {data && (
        <div className="wk-split">
          <Card title="Record integrity">
            <div className="wk-list-rows">
              <div className="wk-list-row"><span>Attendance chain</span><Chip value={data.attendance_chain_ok ? 'active' : 'rejected'} /></div>
              <div className="wk-list-row"><span>Audit log chain</span><Chip value={data.audit_chain_ok ? 'active' : 'rejected'} /></div>
            </div>
          </Card>
        </div>
      )}
      {data && (
        <Card title="Events">
          {data.events.length ? (
            <div className="wk-scroll">
              <table className="wk-table">
                <thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Reason</th></tr></thead>
                <tbody>
                  {data.events.map((e: Row, i: number) => (
                    <tr key={i}>
                      <td className="mono">{fmt(e.at)}</td>
                      <td className="mono">{e.action}</td>
                      <td>{e.target_type}</td>
                      <td>{e.reason ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty text="No events yet" />}
        </Card>
      )}
    </>
  )
}

function getOrCreateBrowserToken(): string {
  const key = 'registafy_dev_tok_v1'
  try {
    const existing = localStorage.getItem(key)
    if (existing && existing.length >= 24) return existing
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    let bin = ''
    bytes.forEach(b => { bin += String.fromCharCode(b) })
    const tok = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
    localStorage.setItem(key, tok)
    return tok
  } catch {
    return ''
  }
}

/* ---------------- Employee Clock In (Compulsory KYC Gate + Clean 3-Stage Flow) ---------------- */
function Today({ ctx }: { ctx: Ctx; go: (p: PageId) => void }) {
  const { data, error, loading, reload } = useLoad(ctx, 'myToday')
  const faceProfile = useLoad<{
    enrolled: boolean
    applicable?: boolean
    locked?: boolean
    face_descriptor?: number[] | null
  }>(ctx, 'myFaceProfile')
  const policy = useLoad<{ proof_policy: 'off' | 'any' | 'biometric'; require_site_geofence: boolean; block_shared_browser: boolean; has_default_site: boolean }>(ctx, 'checkinPolicy')
  const [bioCount, setBioCount] = useState<number | null>(null)
  const [bioSupported, setBioSupported] = useState(false)
  const [stage, setStage] = useState<'ready' | 'locating' | 'location_blocked' | 'verify' | 'processing' | 'result'>('ready')
  const [locCheck, setLocCheck] = useState<{
    lat: number
    lng: number
    accuracy: number
    latestTimestamp: number
    siteName: string | null
    message: string
    boundaryUncertain?: boolean
    hasSite?: boolean
  } | null>(null)
  const [locBlockMsg, setLocBlockMsg] = useState('')
  const [showCamera, setShowCamera] = useState(false)
  const [bioBusy, setBioBusy] = useState(false)
  const [stageErr, setStageErr] = useState('')
  const [result, setResult] = useState<{ tone: 'ok' | 'warn' | 'bad'; title: string; subtitle?: string; checks: string[] } | null>(null)

  const refreshBio = useCallback(async () => {
    const [sup, list] = await Promise.all([isPlatformBiometricSupported(), listBiometrics(ctx.token).catch(() => [])])
    setBioSupported(sup)
    setBioCount(list.length)
  }, [ctx.token])

  useEffect(() => { void refreshBio() }, [refreshBio])

  const eventType: 'clock_in' | 'clock_out' = data?.clocked_in ? 'clock_out' : 'clock_in'
  const proofMode = policy.data?.proof_policy ?? 'any'
  const siteBlocked = Boolean(policy.data?.require_site_geofence && !policy.data?.has_default_site)
  const needsFaceKyc = Boolean(faceProfile.data && faceProfile.data.applicable !== false && !faceProfile.data.enrolled)
  const needsPasskey = Boolean(bioCount === 0 && bioSupported)
  const kycIncomplete = needsFaceKyc || needsPasskey

  // STEP 1: Confirm physical location against server geofence BEFORE allowing face or passkey verification.
  const verifyLocationFirst = async () => {
    setStage('locating')
    setStageErr('')
    setLocBlockMsg('')
    setLocCheck(null)
    try {
      if (!navigator.onLine) throw new Error('You are offline. Connect to confirm your location.')
      const fix = await capturePreciseLocation({
        minMs: 2500,
        maxMs: 12000,
        targetAccuracy: 20,
      }).catch(() => {
        throw new Error('Location access is required. Allow location permission and retry.')
      })

      const check = await api<{
        allowed?: boolean
        has_site?: boolean
        code?: string
        site_name?: string | null
        message?: string
        boundary_uncertain?: boolean
      }>(ctx, 'checkMyLocation', {
        latitude: fix.lat,
        longitude: fix.lng,
        accuracyM: fix.accuracy,
      })

      if (!check?.allowed) {
        setLocBlockMsg(check?.message || 'You are outside the registered workplace location.')
        setStage('location_blocked')
        return
      }

      const confirmed = {
        lat: fix.lat,
        lng: fix.lng,
        accuracy: fix.accuracy,
        latestTimestamp: fix.latestTimestamp,
        siteName: check.site_name ?? null,
        message: check.message || 'Location confirmed.',
        boundaryUncertain: check.boundary_uncertain === true,
        hasSite: check.has_site === true,
      }
      setLocCheck(confirmed)

      if (proofMode === 'off') {
        await submitAttendance({ mode: 'passkey', verifiedLoc: confirmed })
      } else {
        setStage('verify')
      }
    } catch (e) {
      setLocBlockMsg(e instanceof Error ? e.message : 'Could not confirm your location.')
      setStage('location_blocked')
    }
  }

  const submitAttendance = async (proof: {
    bioVer?: { verificationId: string; deviceLabel: string } | null
    face?: FaceCaptureResult | null
    mode: 'face' | 'passkey'
    verifiedLoc?: typeof locCheck
  }) => {
    setStage('processing')
    setStageErr('')
    setResult(null)
    try {
      if (!navigator.onLine) throw new Error('You are offline. Nothing was recorded.')
      // Reuse the Step-1 confirmed fix if fresh (< 60s old), otherwise re-sample.
      let fix = proof.verifiedLoc ?? locCheck
      if (!fix || Date.now() - fix.latestTimestamp > 60_000) {
        const fresh = await capturePreciseLocation({
          minMs: 2500,
          maxMs: 12000,
          targetAccuracy: 20,
        }).catch(() => {
          throw new Error('Allow location access to clock in.')
        })
        fix = {
          lat: fresh.lat,
          lng: fresh.lng,
          accuracy: fresh.accuracy,
          latestTimestamp: fresh.latestTimestamp,
          siteName: fix?.siteName ?? null,
          message: 'Location refreshed.',
        }
      }

      const sendReq = (tok: string) => fetch('/api/attendance-event', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId: ctx.organizationId,
          deviceId: null,
          eventType,
          idempotencyKey: crypto.randomUUID(),
          source: 'web',
          latitude: fix.lat,
          longitude: fix.lng,
          accuracyM: fix.accuracy,
          locationCapturedAt: new Date(fix.latestTimestamp).toISOString(),
          clientCapturedAt: new Date().toISOString(),
          clockOffsetS: 0,
          offline: false,
          biometricVerificationId: proof.bioVer?.verificationId ?? null,
          faceCaptureSha256: proof.face?.sha256 ?? null,
          faceMatchScore: proof.face?.matchScore ?? null,
          livenessChallenge: proof.face?.challenge ?? null,
          verifiedMode: proof.mode,
          browserToken: getOrCreateBrowserToken(),
        }),
      })
      let response = await sendReq(ctx.token)
      if (response.status === 401 && ctx.getFreshToken) {
        const fresh = await ctx.getFreshToken()
        if (fresh) response = await sendReq(fresh)
      }
      const out = await response.json().catch(() => ({})) as Row
      if (!response.ok || !out.ok) throw new Error(out.error || 'Could not record attendance')
      const checks = reasonText(out.reason_codes).filter(Boolean)
      if (proof.face?.matchScore != null) {
        checks.unshift(`Face match ${Math.round(proof.face.matchScore * 100)}%`)
      }
      if (proof.bioVer) {
        checks.unshift('Passkey verified')
      }
      const lateMin = Number(out.late_minutes ?? 0)
      const isLate = eventType === 'clock_in' && lateMin > 0
      if (out.status === 'accepted') {
        setResult({
          tone: isLate ? 'warn' : 'ok',
          title: eventType === 'clock_in'
            ? (isLate ? `Clocked in — late by ${formatLateDuration(lateMin)}` : 'Clocked in on time')
            : 'Clocked out',
          subtitle: isLate ? 'Recorded and flagged as late arrival.' : 'All checks passed.',
          checks,
        })
      } else if (out.status === 'review') {
        setResult({
          tone: 'warn',
          title: eventType === 'clock_in'
            ? (isLate ? `Clocked in (review) — late by ${formatLateDuration(lateMin)}` : 'Clocked in — pending review')
            : 'Clocked out — pending review',
          subtitle: 'Recorded and sent to your supervisor.',
          checks,
        })
      } else {
        setResult({
          tone: 'bad',
          title: 'Clock-in rejected',
          subtitle: 'Fix the item(s) below and try again.',
          checks,
        })
      }
      setStage('result')
      clearOrgCache(ctx.organizationId)
      await reload()
    } catch (e) {
      setResult({
        tone: 'bad',
        title: 'Could not complete check-in',
        checks: [e instanceof Error ? e.message : 'Something went wrong'],
      })
      setStage('result')
    }
  }

  const startPasskeyVerify = async () => {
    setBioBusy(true); setStageErr('')
    try {
      const freshToken = (ctx.getFreshToken ? await ctx.getFreshToken() : null) || ctx.token
      const verified = await verifyBiometric(freshToken, eventType, ctx.organizationId)
      await submitAttendance({ bioVer: verified, mode: 'passkey' })
    } catch (e) {
      setStageErr(friendlyBioError(e, 'Passkey verification failed.'))
    } finally {
      setBioBusy(false)
    }
  }

  const handleFaceVerified = (face: FaceCaptureResult) => {
    setShowCamera(false)
    void submitAttendance({ face, mode: 'face' })
  }

  // Compulsory KYC Onboarding Gate before employees can clock in.
  if (data && kycIncomplete && stage === 'ready') {
    return (
      <div style={{ maxWidth: 540, margin: '0 auto', display: 'grid', gap: 16 }}>
        <section className="wk-card" style={{ textAlign: 'center' }}>
          <h2 style={{ margin: '0 0 6px', fontSize: 20 }}>Complete onboarding KYC</h2>
          <p className="wk-hint" style={{ margin: 0 }}>
            Both steps are required once and locked to your account before you can clock in.
          </p>
        </section>
        <FaceProfileCard
          token={ctx.token}
          organizationId={ctx.organizationId}
          onUpdated={() => { clearOrgCache(ctx.organizationId); void faceProfile.reload() }}
        />
        {bioSupported && (
          <BiometricsPanel
            token={ctx.token}
            organizationId={ctx.organizationId}
            onUpdated={() => void refreshBio()}
          />
        )}
      </div>
    )
  }

  return (
    <div style={{ maxWidth: 460, margin: '0 auto', width: '100%' }}>
      <State loading={loading || (faceProfile.loading && !faceProfile.data)} error={error} />

      {data && stage === 'ready' && (
        <section className="wk-card wk-checkin-hero" style={{ textAlign: 'center', padding: '32px 24px', gap: 18 }}>
          <div>
            <span className="wk-sub">
              {data.shift ? `${data.shift.name} · ${data.shift.site}` : 'No shift assigned today'}
            </span>
            <h2 style={{ fontSize: 32, margin: '6px 0 0' }}>
              {data.shift ? `${data.shift.start} – ${data.shift.end}` : 'Off shift'}
            </h2>
          </div>

          {data.last_event && (
            <p className="wk-hint mono" style={{ margin: 0 }}>
              Last: {String(data.last_event.type).replace(/_/g, ' ')} · {fmt(data.last_event.at)}
            </p>
          )}

          {policy.data && !policy.data.has_default_site && (
            <p className="wk-msg wk-msg-warn" style={{ margin: 0 }}>
              {siteBlocked ? 'Paused until admin sets an office site' : 'No site geofence linked yet'}
            </p>
          )}

          <button
            type="button"
            className="wk-btn wk-clock-btn"
            style={{ width: '100%', padding: '16px 20px', fontSize: 16 }}
            disabled={!data.shift || siteBlocked}
            onClick={() => void verifyLocationFirst()}
          >
            <ShieldCheck size={19} />
            {eventType === 'clock_in' ? 'Clock in' : 'Clock out'}
          </button>
        </section>
      )}

      {stage === 'locating' && (
        <section className="wk-card" style={{ textAlign: 'center', padding: '44px 24px', display: 'grid', gap: 12, placeItems: 'center' }}>
          <LoaderCircle size={28} className="spin" />
          <span className="wk-sub">Step 1 of 3</span>
          <h2 style={{ margin: 0, fontSize: 19 }}>Confirming your location…</h2>
          <span className="wk-hint" style={{ margin: 0 }}>Checking that you are inside your assigned workplace boundary</span>
        </section>
      )}

      {stage === 'location_blocked' && (
        <section className="wk-card" style={{ padding: '28px 24px', display: 'grid', gap: 16 }}>
          <div className="wk-check-card wk-check-bad" role="alert" style={{ margin: 0 }}>
            <div className="wk-check-head">
              <MapPin size={22} />
              <div>
                <b style={{ fontSize: 16 }}>Location check failed</b>
                <p>{locBlockMsg}</p>
              </div>
            </div>
          </div>
          <div className="wk-btn-row" style={{ justifyContent: 'stretch' }}>
            <button type="button" className="wk-btn" style={{ flex: 1 }} onClick={() => void verifyLocationFirst()}>
              Retry location
            </button>
            <button type="button" className="wk-btn wk-ghost" onClick={() => setStage('ready')}>
              Back
            </button>
          </div>
        </section>
      )}

      {data && stage === 'verify' && (
        <section className="wk-card wk-checkin-hero" style={{ padding: '28px 24px', gap: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <span className="wk-sub">Step 2 of 3</span>
              <h2 style={{ margin: '2px 0 0', fontSize: 20 }}>Verify identity</h2>
            </div>
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => setStage('ready')}>Back</button>
          </div>

          {locCheck && (
            <div className={`wk-msg ${locCheck.boundaryUncertain ? 'wk-msg-warn' : 'wk-msg-ok'}`} role="status" style={{ margin: 0 }}>
              <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {locCheck.siteName ? `${locCheck.siteName} · ` : ''}
              {locCheck.message} ({formatAccuracy(locCheck.accuracy)})
            </div>
          )}

          <div style={{ display: 'grid', gap: 10 }}>
            {proofMode !== 'biometric' && (
              <button
                type="button"
                className="wk-step-btn"
                onClick={() => { setStageErr(''); setShowCamera(true) }}
              >
                <Camera size={20} />
                <span>
                  <b>Face verification (recommended)</b>
                  <small>Live challenge + match against your locked KYC face</small>
                </span>
              </button>
            )}
            <button
              type="button"
              className="wk-step-btn"
              disabled={bioBusy || (!bioSupported && bioCount === 0)}
              onClick={() => void startPasskeyVerify()}
            >
              {bioBusy ? <LoaderCircle size={20} className="spin" /> : <Fingerprint size={20} />}
              <span>
                <b>Device passkey</b>
                <small>{bioSupported ? 'Screen lock, fingerprint, or Face ID' : 'Unsupported on this browser'}</small>
              </span>
            </button>
          </div>

          {stageErr && <p className="wk-msg wk-msg-bad" role="alert" style={{ margin: 0 }}>{stageErr}</p>}
        </section>
      )}

      {stage === 'processing' && (
        <section className="wk-card" style={{ textAlign: 'center', padding: '44px 24px', display: 'grid', gap: 12, placeItems: 'center' }}>
          <LoaderCircle size={28} className="spin" />
          <h2 style={{ margin: 0, fontSize: 18 }}>Verifying location &amp; recording…</h2>
          <span className="wk-hint" style={{ margin: 0 }}>Checking GPS boundary and device anti-fraud rules</span>
        </section>
      )}

      {stage === 'result' && result && (
        <section className="wk-card" style={{ padding: '28px 24px', display: 'grid', gap: 16 }}>
          <div className={`wk-check-card wk-check-${result.tone}`} role="status" style={{ margin: 0 }}>
            <div className="wk-check-head">
              {result.tone === 'ok' ? <CheckCircle2 size={22} /> : result.tone === 'warn' ? <Clock size={22} /> : <X size={22} />}
              <div>
                <b style={{ fontSize: 16 }}>{result.title}</b>
                {result.subtitle && <p>{result.subtitle}</p>}
              </div>
            </div>
            {result.checks.length > 0 && (
              <div className="wk-check-pills">
                {result.checks.map((c, i) => <span key={i} className="wk-check-pill">{c}</span>)}
              </div>
            )}
          </div>
          <button
            type="button"
            className="wk-btn"
            style={{ width: '100%' }}
            onClick={() => { setResult(null); setStage('ready') }}
          >
            Done
          </button>
        </section>
      )}

      {showCamera && (
        <CameraFaceCapture
          mode="check"
          enrolledDescriptor={faceProfile.data?.face_descriptor ?? null}
          onCapture={handleFaceVerified}
          onClose={() => setShowCamera(false)}
        />
      )}
    </div>
  )
}

function ShiftsPage({ ctx }: { ctx: Ctx }) {
  const upcoming = useLoad<Row[]>(ctx, 'myUpcoming')
  const first = upcoming.data?.[0]
  const nextChange = upcoming.data?.find(item => item.shift !== first?.shift || item.start !== first?.start)
  return (
    <Card
      title="Upcoming shifts"
      action={nextChange ? (
        <span className="wk-chip wk-warn">
          Next change: {nextChange.date} → {nextChange.shift} ({nextChange.start})
        </span>
      ) : undefined}
    >
      <State loading={upcoming.loading} error={upcoming.error} />
      {upcoming.data && (upcoming.data.length ? (
        <div className="wk-scroll">
          <table className="wk-table">
            <thead><tr><th>Date</th><th>Shift</th><th>Hours</th><th>Site</th></tr></thead>
            <tbody>
              {upcoming.data.map(u => (
                <tr key={u.date}>
                  <td className="mono">{u.date}</td>
                  <td>{u.shift}</td>
                  <td className="mono">{u.start} – {u.end}</td>
                  <td>{u.site}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty text="No upcoming shifts assigned yet" />)}
    </Card>
  )
}

function HistoryPage({ ctx }: { ctx: Ctx }) {
  const { data, error, loading } = useLoad<Row[]>(ctx, 'myAttendance')
  const exportMine = () => {
    if (!data?.length) return
    downloadCsv(
      `my-attendance-${todayIso()}.csv`,
      ['Time', 'Event', 'Status', 'Biometric Verified', 'Notes'],
      data.map(r => [r.at, r.event_type, r.status, r.biometric_verified ? 'Yes' : 'No', reasonText(r.reason_codes).join('; ')]),
    )
  }
  return (
    <Card
      title="Attendance history"
      action={data?.length ? (
        <button type="button" className="wk-btn wk-ghost wk-small" onClick={exportMine}>
          <Download size={14} /> Export my data
        </button>
      ) : undefined}
    >
      <State loading={loading} error={error} />
      {data && (data.length ? (
        <div className="wk-scroll">
          <table className="wk-table">
            <thead><tr><th>Time</th><th>Event</th><th>Status</th><th>Proof</th><th>Notes</th></tr></thead>
            <tbody>
              {data.map(r => (
                <tr key={r.id}>
                  <td className="mono">{fmt(r.at)}</td>
                  <td className="cap">{String(r.event_type).replace(/_/g, ' ')}</td>
                  <td><Chip value={r.status} /></td>
                  <td>
                    <div className="wk-proof-tags">
                      {r.biometric_verified && <span className="wk-chip wk-ok"><Fingerprint size={12} /> Verified</span>}
                      {r.face_capture_sha256 && <span className="wk-chip wk-neutral"><Camera size={12} /> Photo</span>}
                    </div>
                  </td>
                  <td>{reasonText(r.reason_codes).join(' · ')}{r.review_reason ? ` — ${r.review_reason}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty text="No attendance yet" />)}
    </Card>
  )
}

/* ---------------- Plans ---------------- */
function Plans({ orgName }: { orgName: string }) {
  const supportEmail = (import.meta.env.VITE_SUPPORT_EMAIL as string | undefined)?.trim() || ''
  const tiers = [
    {
      name: 'Free',
      tag: 'Current',
      desc: 'Pilots and small teams',
      features: [
        'Invite-only onboarding',
        'GPS geofence & map pin',
        'Device passkey (biometric / PIN)',
        'Shift roster & late reports',
        'Audit log & CSV export',
      ],
      cta: null,
    },
    {
      name: 'Growth',
      tag: 'Soon',
      desc: 'Multi-branch teams',
      features: [
        'Everything in Free',
        'Custom email sender',
        'Site-scoped supervisors',
        'Scheduled payroll exports',
      ],
      cta: supportEmail ? `mailto:${supportEmail}?subject=${encodeURIComponent(`Upgrade inquiry for ${orgName} — Growth plan`)}` : null,
    },
    {
      name: 'Enterprise',
      tag: 'Soon',
      desc: 'Verified ID & SLAs',
      features: [
        'Everything in Growth',
        'Self-hosted face match & liveness',
        'Custom retention policy',
        'Priority onboarding',
      ],
      cta: supportEmail ? `mailto:${supportEmail}?subject=${encodeURIComponent(`Upgrade inquiry for ${orgName} — Enterprise plan`)}` : null,
    },
  ]

  return (
    <div className="plans-grid">
      {tiers.map(tier => (
        <section className={`wk-card plan-card ${tier.tag === 'Current' ? 'plan-current' : ''}`} key={tier.name}>
          <div className="wk-card-head">
            <h3>{tier.name}</h3>
            <span className={`wk-chip ${tier.tag === 'Current' ? 'wk-ok' : 'wk-neutral'}`}>{tier.tag}</span>
          </div>
          <p className="wk-hint">{tier.desc}</p>
          <ul className="plan-list">
            {tier.features.map(f => (
              <li key={f}><CheckCircle2 size={15} /><span>{f}</span></li>
            ))}
          </ul>
          {tier.cta ? (
            <a className="wk-btn wk-ghost" href={tier.cta} style={{ textDecoration: 'none', width: '100%' }}>
              Request upgrade
            </a>
          ) : (
            <button type="button" className="wk-btn wk-ghost" disabled style={{ width: '100%' }}>
              {tier.tag === 'Current' ? 'Active' : 'Coming soon'}
            </button>
          )}
        </section>
      ))}
    </div>
  )
}

/* ---------------- Shell ---------------- */
export function WorkspaceApp({
  token,
  getFreshToken,
  organizationId,
  orgSlug,
  role,
  orgName,
  email,
  onSignOut,
  busy,
}: {
  token: string
  getFreshToken?: () => Promise<string | null>
  organizationId: string
  orgSlug?: string
  role: Role
  orgName: string
  email: string
  onSignOut: () => void
  busy: boolean
}) {
  const pages = NAV[role]
  const initialTab = (() => {
    const t = new URLSearchParams(window.location.search).get('tab') as PageId | null
    return t && pages.includes(t) ? t : pages[0]
  })()
  const [page, setPage] = useState<PageId>(initialTab)
  const [menuOpen, setMenuOpen] = useState(false)
  const [roleAlerts, setRoleAlerts] = useState<Array<{ id: string; old_role: string; new_role: string }>>([])
  const ctx: Ctx = { token, getFreshToken, organizationId, role }
  const title = LABEL[page][0]

  useEffect(() => {
    if (!token) return
    const pull = () => {
      if (document.visibilityState !== 'visible') return
      void api<Array<{ id: string; old_role: string; new_role: string }>>(ctx, 'myRoleNotifications')
        .then(list => { if (Array.isArray(list)) setRoleAlerts(list) })
        .catch(() => undefined)
    }
    pull()
    const timer = window.setInterval(pull, 20_000)
    window.addEventListener('focus', pull)
    document.addEventListener('visibilitychange', pull)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', pull)
      document.removeEventListener('visibilitychange', pull)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, organizationId])

  const dismissAlert = async (id: string) => {
    setRoleAlerts(prev => prev.filter(a => a.id !== id))
    await api(ctx, 'dismissRoleNotification', { notificationId: id }).catch(() => undefined)
  }

  const go = (next: PageId) => {
    setPage(next)
    setMenuOpen(false)
    const url = new URL(window.location.href)
    url.searchParams.set('tab', next)
    window.history.replaceState({}, '', url.pathname + url.search)
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
  }, [page])

  useEffect(() => {
    const onPop = () => {
      const t = new URLSearchParams(window.location.search).get('tab') as PageId | null
      if (t && pages.includes(t)) setPage(t)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [pages])

  // Prefetch the role's primary tabs quietly once token is ready so switching tabs feels instant (0ms spinner).
  useEffect(() => {
    if (!token) return
    const warm: Array<[string, Row?]> = role === 'employee'
      ? [['myToday'], ['myUpcoming'], ['myAttendance'], ['earlyLeave']]
      : [['overview'], ['employees'], ['members'], ['sites'], ['shifts']]
    const timer = window.setTimeout(() => {
      for (const [action, params = {}] of warm) {
        const ck = cacheKey(organizationId, action, JSON.stringify(params))
        if (swrCache.has(ck)) continue
        api({ token, organizationId, role }, action, params)
          .then(data => { swrCache.set(ck, data) })
          .catch(() => undefined)
      }
    }, 150)
    return () => window.clearTimeout(timer)
  }, [token, organizationId, role])

  return (
    <div className="wk-app">
      <header className="wk-mobile-bar">
        <div className="wk-brand">
          <svg width="30" height="30" viewBox="0 0 512 512" aria-hidden="true">
            <rect width="512" height="512" rx="116" fill="#2563EB" />
            <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
            <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <b>Registafy</b>
        </div>
        <button type="button" className="wk-icon-btn" onClick={() => setMenuOpen(v => !v)} aria-label="Menu">
          {menuOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
      </header>

      {menuOpen && <div className="wk-side-backdrop" aria-hidden="true" onClick={() => setMenuOpen(false)} />}
      <aside className={`wk-side ${menuOpen ? 'open' : ''}`}>
        <div className="wk-brand">
          <svg width="30" height="30" viewBox="0 0 512 512" aria-hidden="true">
            <rect width="512" height="512" rx="116" fill="#2563EB" />
            <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
            <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <b>Registafy</b>
        </div>
        <nav aria-label="Workspace">
          {pages.map(id => {
            const [label, Icon] = LABEL[id]
            return (
              <button
                key={id}
                className={id === page ? 'on' : ''}
                aria-current={id === page ? 'page' : undefined}
                onClick={() => go(id)}
              >
                <Icon size={16} strokeWidth={1.6} />
                <span>{label}</span>
              </button>
            )
          })}
        </nav>
        <div className="wk-me">
          <div className="wk-me-head">
            <b>{orgName}</b>
            <span>· {ROLE_NAME[role]}</span>
          </div>
          <small title={email}>{email}</small>
          <div className="wk-me-actions">
            <InstallAppButton />
            <button type="button" onClick={() => { clearOrgCache(organizationId); onSignOut() }} disabled={busy}>
              <LogOut size={13} /> Sign out
            </button>
          </div>
        </div>
      </aside>

      <main className="wk-main">
        <header className="wk-page-head">
          <h1>{title}</h1>
          <span className="wk-page-meta">{orgName} · {ROLE_NAME[role]}</span>
        </header>

        {roleAlerts.map(a => (
          <div key={a.id} className="face-prompt-banner" role="status" style={{ marginBottom: 14, background: '#ecfdf5', borderColor: '#a7f3d0' }}>
            <div>
              <b>Your role has been updated to {ROLE_NAME[a.new_role as Role] ?? a.new_role}</b>
              <span>Previously {ROLE_NAME[a.old_role as Role] ?? a.old_role} · reload or sign in again to refresh all menus</span>
            </div>
            <button type="button" className="wk-btn wk-small wk-ghost" onClick={() => void dismissAlert(a.id)}>
              Dismiss
            </button>
          </div>
        ))}

        {page === 'overview' && <Overview ctx={ctx} go={go} orgSlug={orgSlug} />}
        {page === 'people' && <People ctx={ctx} />}
        {page === 'devices' && <Devices ctx={ctx} />}
        {page === 'sites' && <Sites ctx={ctx} />}
        {page === 'roster' && <Roster ctx={ctx} />}
        {page === 'review' && <Attendance ctx={ctx} onlyReview />}
        {page === 'attendance' && <Attendance ctx={ctx} onlyReview={false} />}
        {page === 'leave' && <EarlyLeave ctx={ctx} />}
        {page === 'audit' && <Audit ctx={ctx} />}
        {page === 'today' && <Today ctx={ctx} go={go} />}
        {page === 'shifts' && <ShiftsPage ctx={ctx} />}
        {page === 'history' && <HistoryPage ctx={ctx} />}
        {page === 'security' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <FaceProfileCard token={token} organizationId={organizationId} onUpdated={() => clearOrgCache(organizationId)} />
            <BiometricsPanel token={token} organizationId={organizationId} />
          </div>
        )}
        {page === 'plans' && <Plans orgName={orgName} />}
      </main>
    </div>
  )
}
