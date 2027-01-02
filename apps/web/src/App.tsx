import { FormEvent, Suspense, lazy, useEffect, useMemo, useState } from 'react'
import {
  ArrowRight,
  Building2,
  CircleUserRound,
  Eye,
  EyeOff,
  Fingerprint,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  MapPin,
  Menu,
  ShieldCheck,
  X,
} from 'lucide-react'
import {
  authClient,
  authConfigurationReady,
  getAccessToken,
  registerAccount,
  requestPasswordReset,
  resendVerificationEmail,
  verifyEmailCode,
} from './auth-client'
import type { Role } from './workspace'
import { CustomSelect } from './components/CustomSelect'
import { FullPageLoader } from './components/LoadingState'

let workspaceModulePromise: Promise<{ default: typeof import('./workspace').WorkspaceApp }> | null = null
function preloadWorkspace() {
  if (!workspaceModulePromise) {
    workspaceModulePromise = import('./workspace').then(m => ({ default: m.WorkspaceApp }))
  }
  return workspaceModulePromise
}
const WorkspaceApp = lazy(preloadWorkspace)
const LocationCapturePage = lazy(() => import('./LocationCapture').then(m => ({ default: m.LocationCapturePage })))

const ACCESS_CACHE_PREFIX = 'registafy_access_v1:'
const ACCESS_CACHE_TTL_MS = 5 * 60 * 1000

const ROLE_SEGMENT: Record<string, string> = {
  owner: 'owner',
  admin: 'admin',
  hr_manager: 'hr',
  supervisor: 'supervisor',
  auditor: 'audit',
  employee: 'employee',
}

function orgRolePath(slug: string, role: string, tab?: string): string {
  const seg = ROLE_SEGMENT[role] || 'employee'
  const base = `/o/${encodeURIComponent(slug)}/${seg}`
  return tab ? `${base}?tab=${encodeURIComponent(tab)}` : base
}

function parseOrgRoute(pathname: string): { slug: string; roleSeg?: string } | null {
  const parts = pathname.replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts[0] !== 'o' || !parts[1]) return null
  return { slug: decodeURIComponent(parts[1]).toLowerCase(), roleSeg: parts[2]?.toLowerCase() }
}

function readCachedAccess(key: string): { membership: Membership; email: string } | null {
  try {
    const raw = sessionStorage.getItem(ACCESS_CACHE_PREFIX + key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { membership?: Membership; email?: string; ts?: number }
    if (!parsed.membership || !parsed.ts || Date.now() - parsed.ts > ACCESS_CACHE_TTL_MS) return null
    return { membership: parsed.membership, email: parsed.email || '' }
  } catch {
    return null
  }
}

function writeCachedAccess(membership: Membership, email: string) {
  try {
    const payload = JSON.stringify({ membership, email, ts: Date.now() })
    sessionStorage.setItem(ACCESS_CACHE_PREFIX + membership.organization_id, payload)
    if (membership.slug) sessionStorage.setItem(ACCESS_CACHE_PREFIX + `slug:${membership.slug.toLowerCase()}`, payload)
  } catch { /* ignore storage quota */ }
}

function clearCachedAccess() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i)
      if (k && k.startsWith(ACCESS_CACHE_PREFIX)) sessionStorage.removeItem(k)
    }
  } catch { /* ignore */ }
}

type AuthSession = { user: { id: string; name?: string | null; email?: string | null } }
type Portal = 'workspace' | 'employee'
type Membership = {
  organization_id: string
  display_name: string
  slug: string
  member_role: string
  organization_status: string
  dashboardPath: string
}
type Page =
  | 'home'
  | 'workspace-login'
  | 'workspace-create'
  | 'workspace-signup'
  | 'employee-login'
  | 'employee-invite-only'
  | 'accept-invite'
  | 'privacy'
  | 'org-login'
  | 'dashboard'
  | 'capture-location'

function resolvePage(pathname: string, hostname: string): Page {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/privacy') return 'privacy'
  if (path === '/capture-location') return 'capture-location'
  if (path === '/accept-invite' || path === '/invite' || path === '/join') return 'accept-invite'
  if (path === '/workspace/create') return 'workspace-create'
  if (path === '/workspace/sign-up' || path === '/workspace/signup' || path === '/workspace/register') return 'workspace-signup'
  if (path === '/employee/sign-up' || path === '/employee/signup' || path === '/sign-up' || path === '/signup') return 'employee-invite-only'
  if (path === '/workspace' || path === '/workspace/login') return 'workspace-login'
  if (path === '/employee' || path === '/employee/login') return 'employee-login'
  const orgRoute = parseOrgRoute(path)
  if (orgRoute) return orgRoute.roleSeg ? 'dashboard' : 'org-login'
  if (path === '/employee/home' || path.startsWith('/app/')) return 'dashboard'
  if (hostname.startsWith('employee.')) return 'employee-login'
  if (hostname.startsWith('app.')) return 'workspace-login'
  return 'home'
}

function navigate(path: string) {
  window.history.pushState({}, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.scrollTo({ top: 0, behavior: 'instant' })
}

function Brand() {
  return (
    <a className="brand" href="/" onClick={e => { e.preventDefault(); navigate('/') }} aria-label="Registafy home">
      <svg className="brand-mark-svg" width="32" height="32" viewBox="0 0 512 512" aria-hidden="true">
        <rect width="512" height="512" rx="116" fill="#2563EB" />
        <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
        <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="brand-name">Registafy</span>
    </a>
  )
}

function EntryHeader() {
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menuOpen])

  const go = (path: string) => {
    setMenuOpen(false)
    navigate(path)
  }

  return (
    <>
      <header className="site-header">
        <Brand />
        <nav className="header-nav" aria-label="Primary">
          <a href="/workspace" onClick={e => { e.preventDefault(); go('/workspace') }}>Organisation</a>
          <a href="/employee" onClick={e => { e.preventDefault(); go('/employee') }}>Employee</a>
          <a className="header-cta" href="/workspace/sign-up" onClick={e => { e.preventDefault(); go('/workspace/sign-up') }}>Create organisation</a>
        </nav>
        <button
          type="button"
          className="mobile-menu-btn"
          aria-label="Open menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(true)}
        >
          <Menu size={20} strokeWidth={1.8} />
        </button>
      </header>

      {menuOpen && (
        <div className="drawer-backdrop" onClick={() => setMenuOpen(false)}>
          <aside className="drawer-panel" role="dialog" aria-modal="true" aria-label="Navigation" onClick={e => e.stopPropagation()}>
            <div className="drawer-head">
              <Brand />
              <button type="button" className="mobile-menu-btn" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                <X size={20} strokeWidth={1.8} />
              </button>
            </div>
            <nav className="drawer-links" aria-label="Mobile navigation">
              <a href="/workspace" onClick={e => { e.preventDefault(); go('/workspace') }}>
                <Building2 size={17} strokeWidth={1.7} /> Organisation sign in
              </a>
              <a href="/employee" onClick={e => { e.preventDefault(); go('/employee') }}>
                <CircleUserRound size={17} strokeWidth={1.7} /> Employee sign in
              </a>
              <a href="/join" onClick={e => { e.preventDefault(); go('/join') }}>
                <Fingerprint size={17} strokeWidth={1.7} /> Join with invite code
              </a>
              <a href="/privacy" onClick={e => { e.preventDefault(); go('/privacy') }}>
                <ShieldCheck size={17} strokeWidth={1.7} /> Privacy & data
              </a>
            </nav>
            <div className="drawer-foot">
              <a className="btn-primary full" href="/workspace/sign-up" onClick={e => { e.preventDefault(); go('/workspace/sign-up') }}>
                Create organisation <ArrowRight size={16} />
              </a>
            </div>
          </aside>
        </div>
      )}
    </>
  )
}

function Footer() {
  return (
    <footer className="site-footer">
      <span>Registafy</span>
      <div style={{ display: 'flex', gap: 16 }}>
        <a href="/privacy" onClick={e => { e.preventDefault(); navigate('/privacy') }} style={{ textDecoration: 'none' }}>Privacy</a>
        <span>© {new Date().getFullYear()}</span>
      </div>
    </footer>
  )
}

function PrivacyPage() {
  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card" style={{ width: 'min(640px, 100%)' }}>
          <div className="auth-card-head">
            <span className="portal-row-icon"><ShieldCheck size={18} strokeWidth={1.6} /></span>
            <h1>Privacy & data protection</h1>
            <p className="muted">How Registafy handles workforce and attendance data (NDPA-aligned)</p>
          </div>
          <div className="privacy-list">
            <div>
              <b>Account identity</b>
              <p>Work email, name, and organisation role managed via Neon Auth with encrypted transit and storage.</p>
            </div>
            <div>
              <b>Device passkeys (on-device only)</b>
              <p>Platform passkeys verify your device authenticator (biometric or PIN). Registafy stores only a WebAuthn public key for signature verification.</p>
            </div>
            <div>
              <b>Location (site setup &amp; check-in)</b>
              <p>Site coordinates are stored when an admin configures a workplace boundary. Employee coordinates are requested only when clocking in or out — never in the background.</p>
            </div>
            <div>
              <b>Face &amp; camera verification</b>
              <p>During onboarding, Registafy stores a locked reference JPEG and a 128-number mathematical face template locally on our database for one-to-one check-in verification (blink, smile, or look up). Raw reference photos are hidden from employees and cannot be self-deleted; resets require admin approval. Automated checks run in your browser at zero third-party cost — advanced injection-attack detection (server PAD) is planned for a future phase.</p>
            </div>
            <div>
              <b>Cross-border processing</b>
              <p>Database and auth services run on Neon (AWS US East 2) and web hosting runs on Netlify.</p>
            </div>
            <div>
              <b>Your rights</b>
              <p>Employees can export their own attendance history as CSV inside History, revoke linked biometric devices anytime, or ask their organisation owner to update or archive their record.</p>
            </div>
          </div>
          <div className="auth-links">
            <a href="/" onClick={e => { e.preventDefault(); navigate('/') }}>Back to home</a>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function PasswordInput({
  value,
  onChange,
  placeholder,
  autoComplete,
  minLength,
  required = true,
}: {
  value: string
  onChange: (next: string) => void
  placeholder?: string
  autoComplete?: string
  minLength?: number
  required?: boolean
}) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="password-wrap">
      <input
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        required={required}
        minLength={minLength}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible(v => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
      >
        {visible ? <EyeOff size={16} strokeWidth={1.7} /> : <Eye size={16} strokeWidth={1.7} />}
      </button>
    </div>
  )
}

function HomePage() {
  return (
    <div className="page">
      <EntryHeader />
      <main className="hero">
        <div className="hero-copy">
          <h1>Verified attendance for your team</h1>
          <p className="hero-lead">
            Set your office boundary, invite staff, and verify every shift with GPS and device biometrics.
          </p>
          <div className="hero-actions">
            <a className="btn-primary" href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>
              Create organisation <ArrowRight size={16} />
            </a>
            <a className="btn-secondary" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
              Employee sign in
            </a>
          </div>
          <a className="hero-code-link" href="/join" onClick={e => { e.preventDefault(); navigate('/join') }}>
            Have a 6-digit invite code?
          </a>

          <div className="hero-facts">
            <div><MapPin size={15} strokeWidth={1.7} /><span>GPS geofence</span></div>
            <div><Fingerprint size={15} strokeWidth={1.7} /><span>Face ID / Print</span></div>
            <div><ShieldCheck size={15} strokeWidth={1.7} /><span>Audit trail</span></div>
          </div>
        </div>

        <section className="portal-card" aria-label="Portal access">
          <a className="portal-row" href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>
            <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
            <span className="portal-row-text">
              <b>Organisation</b>
              <small>Owners, HR, supervisors</small>
            </span>
            <ArrowRight size={16} />
          </a>

          <a className="portal-row" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
            <span className="portal-row-icon"><CircleUserRound size={18} strokeWidth={1.6} /></span>
            <span className="portal-row-text">
              <b>Employee</b>
              <small>Clock in, shifts, history</small>
            </span>
            <ArrowRight size={16} />
          </a>

          <div className="portal-card-foot">
            <span>Invite-only staff onboarding</span>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function OrgSignUpPage() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [otp, setOtp] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [verifiedDone, setVerifiedDone] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [resending, setResending] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [complete, setComplete] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(''); setMessage('')
    if (!authConfigurationReady) {
      setError('Account registration is not configured for this deployment.')
      return
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.')
      return
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.')
      return
    }
    setSubmitting(true)
    try {
      const res = await registerAccount({
        name,
        email,
        password,
        callbackURL: `${window.location.origin}/workspace/create`,
      })
      if (!res.ok) {
        setError(res.error)
        return
      }
      setPassword('')
      setConfirmPassword('')
      if (res.hasSession) {
        navigate('/workspace/create')
        return
      }
      setComplete(true)
      setMessage(`Enter the 6-digit code sent to ${email.trim().toLowerCase()}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message.slice(0, 200) : 'Unexpected registration error.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleVerifyCode = async (event: FormEvent) => {
    event.preventDefault()
    setError(''); setMessage(''); setVerifying(true)
    try {
      const res = await verifyEmailCode(email, otp)
      if (!res.ok) {
        setError(res.error)
        return
      }
      if (res.hasSession) {
        navigate('/workspace/create')
        return
      }
      setVerifiedDone(true)
      setMessage('Email verified. Sign in to create your workspace.')
    } finally {
      setVerifying(false)
    }
  }

  const handleResend = async () => {
    setResending(true); setError('')
    try {
      const res = await resendVerificationEmail(email, `${window.location.origin}/workspace/create`)
      if (!res.ok) setError(res.error)
      else setMessage(`A new 6-digit code was sent to ${email.trim().toLowerCase()}.`)
    } finally {
      setResending(false)
    }
  }

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card" aria-labelledby="signup-title">
          <div className="auth-card-head">
            <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
            <h1 id="signup-title">Register organisation</h1>
            <p className="muted">Create your owner account, then add your workspace and invite workers</p>
          </div>

          {complete ? (
            verifiedDone ? (
              <div className="auth-state-box">
                <div className="status-row"><span className="dot dot-ok" /><b>Email verified</b></div>
                <p>{message}</p>
                <button className="btn-primary full" type="button" onClick={() => navigate('/workspace')}>
                  Continue to sign in <ArrowRight size={16} />
                </button>
              </div>
            ) : (
              <form className="form" onSubmit={e => void handleVerifyCode(e)}>
                <div className="status-row"><span className="dot dot-ok" /><b>Check your email</b></div>
                <p className="muted">{message}</p>
                <label className="field">
                  <span>Verification code</span>
                  <input
                    className="otp-input mono"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={6}
                    value={otp}
                    onChange={e => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                  />
                </label>
                <button className="btn-primary full" type="submit" disabled={verifying || otp.length < 6}>
                  {verifying ? <><LoaderCircle size={16} className="spin" /> Verifying</> : 'Verify email'}
                </button>
                <div className="auth-btn-stack" style={{ marginTop: 4 }}>
                  <button className="btn-secondary full" type="button" disabled={resending} onClick={() => void handleResend()}>
                    {resending ? <LoaderCircle size={15} className="spin" /> : null} Resend code
                  </button>
                </div>
              </form>
            )
          ) : (
            <form className="form" onSubmit={e => void submit(e)}>
              <label className="field">
                <span>Full name</span>
                <input autoComplete="name" required minLength={2} maxLength={120} value={name} onChange={e => setName(e.target.value)} placeholder="Ada Okafor" />
              </label>
              <label className="field">
                <span>Work email</span>
                <input type="email" autoComplete="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" />
              </label>
              <label className="field">
                <span>Password</span>
                <PasswordInput autoComplete="new-password" minLength={8} value={password} onChange={setPassword} placeholder="At least 8 characters" />
              </label>
              <label className="field">
                <span>Confirm password</span>
                <PasswordInput autoComplete="new-password" minLength={8} value={confirmPassword} onChange={setConfirmPassword} placeholder="Repeat password" />
              </label>
              <button className="btn-primary full" type="submit" disabled={submitting}>
                {submitting ? <><LoaderCircle size={16} className="spin" /> Creating account</> : 'Create owner account'}
              </button>
            </form>
          )}

          {error && <p className="notice notice-err" role="alert">{error}</p>}

          <div className="auth-links">
            <a href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>
              Already have an account? Sign in
            </a>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function EmployeeInviteOnlyPage() {
  const token = new URLSearchParams(window.location.search).get('token')
  useEffect(() => {
    if (token) navigate(`/accept-invite?token=${encodeURIComponent(token)}`)
  }, [token])

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          <div className="auth-card-head">
            <span className="portal-row-icon"><CircleUserRound size={18} strokeWidth={1.6} /></span>
            <h1>Invite required</h1>
            <p className="muted">Employee accounts cannot be created publicly. Open the invite link sent to you by your organisation.</p>
          </div>
          <div className="auth-btn-stack">
            <a className="btn-primary full" href="/accept-invite" onClick={e => { e.preventDefault(); navigate('/accept-invite') }}>
              Enter 6-digit invite code <ArrowRight size={16} />
            </a>
            <a className="btn-secondary full" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
              Employee sign in
            </a>
            <a className="btn-secondary full" href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>
              Register an organisation
            </a>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

type InvitePreview = {
  valid: boolean
  reason?: string
  kind?: 'employee' | 'member'
  organization_name?: string
  email?: string
  role?: string
  first_name?: string
  last_name?: string
  expires_at?: string
}

function AcceptInvitePage() {
  const token = useMemo(() => new URLSearchParams(window.location.search).get('token')?.trim() || '', [])
  const initialCode = useMemo(() => (new URLSearchParams(window.location.search).get('code') || '').replace(/\D/g, '').slice(0, 6), [])
  const [inviteCode, setInviteCode] = useState(initialCode)
  const [activeCode, setActiveCode] = useState(initialCode)
  const [preview, setPreview] = useState<InvitePreview | null>(null)
  const [loading, setLoading] = useState(Boolean(token || initialCode.length === 6))
  const [lookupBusy, setLookupBusy] = useState(false)
  const [sessionEmail, setSessionEmail] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [existingAccount, setExistingAccount] = useState(false)
  const [needsOtp, setNeedsOtp] = useState(false)
  const [otp, setOtp] = useState('')
  const [notice, setNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const invalidReason: Record<string, string> = {
    missing: 'Enter your 6-digit invite code or open the invite link from your organisation.',
    invalid_code: 'Enter a valid 6-digit invite code.',
    not_found: 'This invitation link or code is not valid.',
    used: 'This invitation has already been used.',
    revoked: 'This invitation was revoked by the organisation.',
    expired: 'This invitation has expired. Ask your organisation for a new one.',
    rate_limited: 'Too many attempts. Wait 15 minutes and try again.',
    org_unavailable: 'This organisation workspace is currently unavailable.',
  }

  const applyPreview = (data: InvitePreview, currentEmail: string | null) => {
    setPreview(data)
    if (data.first_name || data.last_name) {
      setName(`${data.first_name ?? ''} ${data.last_name ?? ''}`.trim())
    }
    setSessionEmail(currentEmail)
  }

  useEffect(() => {
    let active = true
    const init = async () => {
      if (!token && initialCode.length !== 6) {
        if (active) setLoading(false)
        return
      }
      try {
        const qs = token ? `token=${encodeURIComponent(token)}` : `code=${encodeURIComponent(initialCode)}`
        const [res, userRes] = await Promise.all([
          fetch(`/api/invite?${qs}`, { cache: 'no-store' }),
          authClient ? authClient.getUser().catch(() => null) : Promise.resolve(null),
        ])
        const data = await res.json().catch(() => ({ valid: false, reason: 'error' })) as InvitePreview
        if (!active) return
        applyPreview(data, userRes?.data?.user?.email?.toLowerCase() ?? null)
      } catch {
        if (active) setPreview({ valid: false, reason: 'error' })
      } finally {
        if (active) setLoading(false)
      }
    }
    void init()
    return () => { active = false }
  }, [token, initialCode])

  const lookupCode = async (e: FormEvent) => {
    e.preventDefault()
    const clean = inviteCode.replace(/\D/g, '')
    if (clean.length !== 6) {
      setError('Enter the 6-digit invite code from your organisation.')
      return
    }
    setError(''); setNotice(''); setLookupBusy(true)
    try {
      const [res, userRes] = await Promise.all([
        fetch(`/api/invite?code=${encodeURIComponent(clean)}`, { cache: 'no-store' }),
        authClient ? authClient.getUser().catch(() => null) : Promise.resolve(null),
      ])
      const data = await res.json().catch(() => ({ valid: false, reason: 'error' })) as InvitePreview & { error?: string }
      if (!data.valid) {
        setError(data.error || invalidReason[data.reason || ''] || 'That 6-digit code could not be found.')
        return
      }
      setActiveCode(clean)
      applyPreview(data, userRes?.data?.user?.email?.toLowerCase() ?? null)
    } catch {
      setError('Could not check your invite code. Try again.')
    } finally {
      setLookupBusy(false)
    }
  }

  const redeem = async (accessToken: string) => {
    const body = token ? { token } : { code: activeCode }
    const res = await fetch('/api/invite', {
      method: 'POST',
      credentials: 'omit',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; organization_id?: string; dashboard_path?: string }
    if (!res.ok || !payload.ok || !payload.organization_id) {
      throw new Error(payload.error || 'Could not accept invitation.')
    }
    navigate(`${payload.dashboard_path || '/employee/home'}?organizationId=${encodeURIComponent(payload.organization_id)}`)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!preview?.email || !authClient) return
    setError(''); setNotice('')
    setSubmitting(true)
    try {
      if (existingAccount) {
        const signIn = await authClient.signInWithPassword({ email: preview.email, password })
        if (signIn.error) {
          if (/verif/i.test(signIn.error.message || '')) {
            setNeedsOtp(true)
            setNotice(`Enter the 6-digit email verification code sent to ${preview.email}.`)
            return
          }
          throw new Error(signIn.error.message || 'Invalid password.')
        }
      } else {
        if (password.length < 8) throw new Error('Password must be at least 8 characters.')
        if (password !== confirmPassword) throw new Error('Passwords do not match.')
        const reg = await registerAccount({
          name: name.trim() || preview.email.split('@')[0],
          email: preview.email,
          password,
          callbackURL: token ? `${window.location.origin}/accept-invite?token=${encodeURIComponent(token)}` : `${window.location.origin}/accept-invite?code=${encodeURIComponent(activeCode)}`,
        })
        if (!reg.ok) {
          if (/already exists/i.test(reg.error)) {
            setExistingAccount(true)
            throw new Error('Account already exists for this email. Enter your password to accept.')
          }
          throw new Error(reg.error)
        }
        if (!reg.hasSession) {
          const signIn = await authClient.signInWithPassword({ email: preview.email, password })
          if (signIn.error) {
            setNeedsOtp(true)
            setNotice(`We sent a 6-digit verification code to ${preview.email}. Enter it below to finish activating your account.`)
            return
          }
        }
      }
      const accessToken = await getAccessToken()
      if (!accessToken) throw new Error('Could not establish session. Verify your email, then try again.')
      await redeem(accessToken)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not join organisation.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault()
    if (!preview?.email || !authClient) return
    setError(''); setNotice(''); setSubmitting(true)
    try {
      const checked = await verifyEmailCode(preview.email, otp.trim())
      if (!checked.ok) throw new Error(checked.error)
      const signIn = await authClient.signInWithPassword({ email: preview.email, password })
      if (signIn.error) throw new Error(signIn.error.message || 'Email verified. Enter your password to continue.')
      const accessToken = await getAccessToken()
      if (!accessToken) throw new Error('Could not establish session. Please sign in again.')
      await redeem(accessToken)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification code.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleResendOtp = async () => {
    if (!preview?.email) return
    setError(''); setNotice('')
    const sent = await resendVerificationEmail(preview.email)
    if (sent.ok) setNotice(`A fresh verification code was sent to ${preview.email}.`)
    else setError(sent.error)
  }

  const handleAcceptSignedIn = async () => {
    setError(''); setSubmitting(true)
    try {
      const accessToken = await getAccessToken()
      if (!accessToken) throw new Error('Please sign in again.')
      await redeem(accessToken)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not accept invitation.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSignOut = async () => {
    clearCachedAccess()
    await authClient?.signOut()
    setSessionEmail(null)
  }

  if (loading) return <FullPageLoader label="Checking invitation" />
  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          {!preview ? (
            <>
              <div className="auth-card-head">
                <span className="portal-row-icon"><CircleUserRound size={18} strokeWidth={1.6} /></span>
                <h1>Join with invite code</h1>
                <p className="muted">Enter the 6-digit code from your organisation to find your account and create your password.</p>
              </div>
              <form className="form" onSubmit={e => void lookupCode(e)}>
                <label className="field">
                  <span>6-digit invite code</span>
                  <input
                    className="otp-input mono"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="000000"
                    value={inviteCode}
                    onChange={e => setInviteCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    required
                  />
                </label>
                <button className="btn-primary full" type="submit" disabled={lookupBusy || inviteCode.length !== 6}>
                  {lookupBusy ? <LoaderCircle size={16} className="spin" /> : null}
                  Continue <ArrowRight size={16} />
                </button>
              </form>
              {error && <p className="notice notice-err" role="alert">{error}</p>}
              <div className="auth-links">
                <a href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>Already activated? Sign in</a>
              </div>
            </>
          ) : !preview.valid ? (
            <div className="auth-state-box">
              <span className="portal-row-icon"><CircleUserRound size={18} strokeWidth={1.6} /></span>
              <h1>Invite unavailable</h1>
              <p>{invalidReason[preview.reason || ''] || 'This invitation cannot be used.'}</p>
              <div className="auth-btn-stack">
                <button type="button" className="btn-primary full" onClick={() => { setPreview(null); setActiveCode(''); setInviteCode(''); setError('') }}>
                  Try a 6-digit code
                </button>
                <a className="btn-secondary full" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
                  Go to sign in
                </a>
              </div>
            </div>
          ) : (
            <>
              <div className="auth-card-head">
                <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
                <h1>Join {preview.organization_name}</h1>
                <p className="muted">
                  Invited as <b className="cap">{String(preview.role || 'employee').replace(/_/g, ' ')}</b>
                </p>
              </div>

              {sessionEmail && sessionEmail === preview.email?.toLowerCase() ? (
                <div className="auth-state-box">
                  <p>Signed in as <b>{sessionEmail}</b>.</p>
                  <button className="btn-primary full" type="button" disabled={submitting} onClick={() => void handleAcceptSignedIn()}>
                    {submitting ? <LoaderCircle size={16} className="spin" /> : null} Accept invitation & join
                  </button>
                </div>
              ) : sessionEmail ? (
                <div className="auth-state-box">
                  <p>You are signed in as <b>{sessionEmail}</b>, but this invite is for <b>{preview.email}</b>.</p>
                  <button className="btn-secondary full" type="button" onClick={() => void handleSignOut()}>
                    <LogOut size={15} /> Sign out to switch account
                  </button>
                </div>
              ) : needsOtp ? (
                <form className="form" onSubmit={e => void handleVerifyOtp(e)}>
                  <label className="field">
                    <span>Email verification code</span>
                    <input
                      className="otp-input mono"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      placeholder="000000"
                      value={otp}
                      onChange={e => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      required
                    />
                  </label>
                  <button className="btn-primary full" type="submit" disabled={submitting || otp.length !== 6}>
                    {submitting ? <LoaderCircle size={16} className="spin" /> : null} Verify & activate account
                  </button>
                  <button className="inline-link" type="button" onClick={() => void handleResendOtp()}>
                    Resend email code
                  </button>
                </form>
              ) : (
                <form className="form" onSubmit={e => void handleSubmit(e)}>
                  <label className="field">
                    <span>Invited email</span>
                    <input type="email" value={preview.email || ''} readOnly className="input-readonly" />
                  </label>
                  {!existingAccount && (
                    <label className="field">
                      <span>Full name</span>
                      <input required minLength={2} maxLength={120} value={name} onChange={e => setName(e.target.value)} placeholder="Your full name" />
                    </label>
                  )}
                  <label className="field">
                    <span>{existingAccount ? 'Password' : 'Create password'}</span>
                    <PasswordInput autoComplete={existingAccount ? 'current-password' : 'new-password'} minLength={existingAccount ? 1 : 8} value={password} onChange={setPassword} placeholder={existingAccount ? 'Enter password' : 'At least 8 characters'} />
                  </label>
                  {!existingAccount && (
                    <label className="field">
                      <span>Confirm password</span>
                      <PasswordInput autoComplete="new-password" minLength={8} value={confirmPassword} onChange={setConfirmPassword} placeholder="Repeat password" />
                    </label>
                  )}
                  <button className="btn-primary full" type="submit" disabled={submitting}>
                    {submitting ? <LoaderCircle size={16} className="spin" /> : null}
                    {existingAccount ? 'Sign in & join' : 'Create account & join'}
                  </button>
                  <button className="inline-link" type="button" onClick={() => { setExistingAccount(v => !v); setError('') }}>
                    {existingAccount ? 'Need to set a password instead?' : 'Already have an account with this email?'}
                  </button>
                </form>
              )}

              {notice && <p className="notice notice-ok" role="status">{notice}</p>}
              {error && <p className="notice notice-err" role="alert">{error}</p>}
            </>
          )}
        </section>
      </main>
      <Footer />
    </div>
  )
}

function WorkspaceCreatePage() {
  const [signedIn, setSignedIn] = useState(false)
  const [checking, setChecking] = useState(true)
  const [legalName, setLegalName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [timezone, setTimezone] = useState('Africa/Lagos')
  const [userEmail, setUserEmail] = useState('')
  const [needsVerify, setNeedsVerify] = useState(false)
  const [otp, setOtp] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [notice, setNotice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState(false)

  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        if (!authClient) return
        const [sess, userRes] = await Promise.all([authClient.getSession({ forceFetch: true }), authClient.getUser()])
        if (!active) return
        setSignedIn(Boolean(sess.data?.session?.access_token))
        setUserEmail(userRes.data?.user?.email?.toLowerCase() ?? '')
      } catch {
        if (active) setSignedIn(false)
      } finally {
        if (active) setChecking(false)
      }
    }
    void check()
    return () => { active = false }
  }, [])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(''); setNotice('')
    const fresh = authClient ? await authClient.getSession({ forceFetch: true }) : null
    const token = fresh?.data?.session?.access_token ?? await getAccessToken()
    if (!token) {
      setSignedIn(false)
      setError('Sign in before creating a workspace.')
      return
    }
    setSubmitting(true)
    try {
      const response = await fetch('/api/portal-access', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({ legalName, displayName, slug, timezone }),
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; code?: string; error?: string; organizationId?: string }
      if (!response.ok || !payload.ok || !payload.organizationId) {
        if (payload.code === 'EMAIL_NOT_VERIFIED') {
          setNeedsVerify(true)
          setNotice(userEmail ? `Enter the 6-digit code sent to ${userEmail}, or send a new code.` : 'Verify your email with a 6-digit code below.')
        }
        setError(payload.error || 'Could not create workspace.')
        return
      }
      setNeedsVerify(false)
      setCreated(true)
      navigate(`/app/owner?organizationId=${encodeURIComponent(payload.organizationId)}`)
    } catch {
      setError('Network error while creating workspace.')
    } finally {
      setSubmitting(false)
    }
  }

  const sendCode = async () => {
    if (!userEmail) return
    setVerifying(true); setError(''); setNotice('')
    try {
      const res = await resendVerificationEmail(userEmail, `${window.location.origin}/workspace/create`)
      if (!res.ok) setError(res.error)
      else setNotice(`A new 6-digit code was sent to ${userEmail}.`)
    } finally {
      setVerifying(false)
    }
  }

  const verifyCode = async () => {
    if (!userEmail || otp.length < 6) return
    setVerifying(true); setError(''); setNotice('')
    try {
      const res = await verifyEmailCode(userEmail, otp)
      if (!res.ok) { setError(res.error); return }
      setOtp('')
      setNeedsVerify(false)
      await authClient?.getSession({ forceFetch: true })
      setNotice('Email verified. Click Create workspace to finish.')
    } finally {
      setVerifying(false)
    }
  }

  const updateDisplayName = (value: string) => {
    setDisplayName(value)
    const prevAuto = displayName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
    if (!slug || slug === prevAuto) {
      setSlug(value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48))
    }
  }

  if (checking) return <FullPageLoader label="Opening workspace setup" />
  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          <div className="auth-card-head">
            <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
            <h1>New workspace</h1>
            <p className="muted">Starts active on the Free plan — no card required</p>
          </div>

          {!signedIn ? (
            <div className="auth-state-box">
              <p>Sign in with a verified email to create your organisation workspace.</p>
              <div className="auth-btn-stack">
                <a className="btn-primary full" href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>
                  Sign in <ArrowRight size={16} />
                </a>
                <a className="btn-secondary full" href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>
                  Create owner account
                </a>
              </div>
            </div>
          ) : (
            <form className="form" onSubmit={e => void submit(e)}>
              <label className="field">
                <span>Legal name</span>
                <input required minLength={2} maxLength={200} value={legalName} onChange={e => setLegalName(e.target.value)} placeholder="Acme Operations Ltd" />
              </label>
              <label className="field">
                <span>Display name</span>
                <input required minLength={2} maxLength={120} value={displayName} onChange={e => updateDisplayName(e.target.value)} placeholder="Acme" />
              </label>
              <label className="field">
                <span>Workspace address</span>
                <div className="slug-input">
                  <input required minLength={3} maxLength={48} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value={slug} onChange={e => setSlug(e.target.value.toLowerCase())} placeholder="acme" />
                  <span>.registafy</span>
                </div>
              </label>
              <label className="field">
                <span>Timezone</span>
                <CustomSelect
                  value={timezone}
                  onChange={setTimezone}
                  ariaLabel="Timezone"
                  options={[
                    { value: 'Africa/Lagos', label: 'Africa/Lagos (WAT)', meta: 'Nigeria, West Africa' },
                    { value: 'Etc/UTC', label: 'UTC', meta: 'Coordinated Universal Time' },
                    { value: 'Europe/London', label: 'Europe/London', meta: 'GMT / BST' },
                    { value: 'America/New_York', label: 'America/New_York', meta: 'EST / EDT' },
                  ]}
                />
              </label>
              <p className="muted" style={{ fontSize: 12.5 }}>
                You will add your office address, map pin, and geofence boundary right after in <b>Sites</b>.
              </p>
              <button className="btn-primary full" type="submit" disabled={submitting || created}>
                {submitting ? <><LoaderCircle size={16} className="spin" /> Creating</> : 'Create workspace'}
              </button>
            </form>
          )}

          {needsVerify && (
            <div className="otp-inline-box" style={{ marginTop: 16 }}>
              <label className="field">
                <span className="field-row">
                  <span>6-digit verification code</span>
                  <button type="button" className="inline-link" disabled={verifying} onClick={() => void sendCode()}>Send new code</button>
                </span>
                <div className="invite-url-row">
                  <input
                    className="otp-input mono"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={otp}
                    onChange={e => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                  />
                  <button className="btn-primary" type="button" disabled={verifying || otp.length < 6} onClick={() => void verifyCode()}>
                    Verify
                  </button>
                </div>
              </label>
            </div>
          )}

          {notice && <p className="notice notice-ok" role="status">{notice}</p>}
          {error && <p className="notice notice-err" role="alert">{error}</p>}

          <div className="auth-links">
            <a href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>Back to sign in</a>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function LoginPage({ portal, targetSlug }: { portal: Portal | 'any'; targetSlug?: string }) {
  const isEmployee = portal === 'employee'
  const [session, setSession] = useState<AuthSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [resetMode, setResetMode] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [serverVerified, setServerVerified] = useState(false)
  const [emailVerified, setEmailVerified] = useState(true)
  const [needsVerify, setNeedsVerify] = useState(false)
  const [loginOtp, setLoginOtp] = useState('')
  const [pendingInvites, setPendingInvites] = useState(0)
  const [memberships, setMemberships] = useState<Membership[]>([])
  const [membershipLoading, setMembershipLoading] = useState(false)
  const [accessError, setAccessError] = useState('')

  const loadMemberships = async (token: string, expectedSubject: string) => {
    setMembershipLoading(true); setAccessError('')
    try {
      // Never filter out an owner/admin just because they tapped "Employee sign in" (or vice versa).
      const response = await fetch('/api/portal-access', {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'omit',
        cache: 'no-store',
      })
      const result = await response.json().catch(() => ({})) as {
        ok?: boolean
        subject?: string
        error?: string
        emailVerified?: boolean
        pendingUnverifiedInvitations?: number
        memberships?: Membership[]
      }
      if (!response.ok) {
        setServerVerified(response.status !== 401)
        setMemberships([])
        setAccessError(result.error || 'Could not load organisation access.')
        return
      }
      if (result.subject && result.subject !== expectedSubject) {
        setServerVerified(false)
        setMemberships([])
        setAccessError('Session mismatch. Please sign in again.')
        return
      }
      setServerVerified(true)
      setEmailVerified(result.emailVerified !== false)
      setPendingInvites(Number(result.pendingUnverifiedInvitations ?? 0))
      const list = Array.isArray(result.memberships) ? result.memberships : []
      setMemberships(list)
      const matchSlug = targetSlug ? list.find(item => item.slug.toLowerCase() === targetSlug) : null
      const single = !targetSlug && list.length === 1 && ['active', 'trial'].includes(list[0].organization_status) ? list[0] : null
      const auto = matchSlug && ['active', 'trial'].includes(matchSlug.organization_status) ? matchSlug : single
      if (auto && result.emailVerified !== false) {
        writeCachedAccess(auto, '')
        let returnTo = ''
        try {
          const saved = sessionStorage.getItem('registafy_return_to') || ''
          sessionStorage.removeItem('registafy_return_to')
          if (saved.startsWith('/o/')) returnTo = saved
        } catch { /* ignore */ }
        navigate(returnTo || orgRolePath(auto.slug, auto.member_role))
        return
      }
    } catch {
      setMemberships([])
      setAccessError('Could not reach workspace access service.')
    } finally {
      setMembershipLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    const loadSession = async () => {
      if (!authClient) { if (active) setLoading(false); return }
      try {
        const result = await authClient.getSession()
        if (!active) return
        const sess = result.data?.session
        const nextUser = sess?.user ?? null
        const next = nextUser ? { user: nextUser } as AuthSession : null
        setSession(next)
        const token = sess?.access_token
        if (next && token) {
          void preloadWorkspace()
          await loadMemberships(token, next.user.id)
        }
      } catch {
        if (active) setError('Could not check session.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadSession()
    return () => { active = false }
  }, [portal])

  const handleSignIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!authClient) return
    setSubmitting(true); setError(''); setNotice('')
    try {
      if (resetMode) {
        const res = await requestPasswordReset(email, `${window.location.origin}/${isEmployee ? 'employee' : 'workspace'}`)
        if (!res.ok) setError(res.error)
        else { setNotice(`If ${email.trim()} exists, a reset link was sent.`); setResetMode(false) }
        return
      }
      const result = await authClient.signInWithPassword({ email: email.trim().toLowerCase(), password })
      if (result.error) {
        const msg = result.error.message || 'Invalid email or password.'
        if (/email verification|not verified|verify your email/i.test(msg)) {
          setNeedsVerify(true)
          setNotice(`Enter the 6-digit code sent to ${email.trim().toLowerCase()}, or request a new code.`)
          return
        }
        setError(msg)
        return
      }
      setNeedsVerify(false)
      const current = await authClient.getSession()
      const sess = current.data?.session
      const next = sess?.user ? { user: sess.user } as AuthSession : null
      setSession(next)
      const token = sess?.access_token
      if (next && token) await loadMemberships(token, next.user.id)
      else { setServerVerified(false); setMemberships([]) }
      setPassword('')
    } catch {
      setError('Could not complete sign-in.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleResend = async () => {
    const target = session?.user.email || email
    if (!target) return
    setSubmitting(true); setError(''); setNotice('')
    try {
      const res = await resendVerificationEmail(target, `${window.location.origin}/${isEmployee ? 'employee' : 'workspace'}`)
      if (!res.ok) setError(res.error)
      else setNotice(`6-digit code sent to ${target}.`)
    } finally {
      setSubmitting(false)
    }
  }

  const handleVerifyInline = async (e: FormEvent) => {
    e.preventDefault()
    const target = session?.user.email || email
    if (!target) return
    setSubmitting(true); setError(''); setNotice('')
    try {
      const res = await verifyEmailCode(target, loginOtp)
      if (!res.ok) { setError(res.error); return }
      setLoginOtp('')
      setEmailVerified(true)
      setNeedsVerify(false)
      const freshToken = await getAccessToken()
      if (freshToken && session?.user.id) {
        setNotice('Email verified.')
        await loadMemberships(freshToken, session.user.id)
      } else {
        setNotice('Email verified. Click Sign in to continue.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleSignOut = async () => {
    if (!authClient) return
    setSubmitting(true)
    try {
      clearCachedAccess()
      await authClient.signOut()
      setSession(null)
      setServerVerified(false)
      setMemberships([])
      setAccessError('')
    } finally {
      setSubmitting(false)
    }
  }

  if (loading) return <FullPageLoader label="Opening Registafy" />
  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card" aria-labelledby="login-title">
          <div className="auth-card-head">
            <span className="portal-row-icon">{isEmployee ? <CircleUserRound size={18} strokeWidth={1.6} /> : <Building2 size={18} strokeWidth={1.6} />}</span>
            <h1 id="login-title">
              {session
                ? 'Select workspace'
                : targetSlug
                  ? `Sign in to ${targetSlug}`
                  : isEmployee
                    ? 'Employee sign in'
                    : portal === 'any'
                      ? 'Sign in'
                      : 'Organisation sign in'}
            </h1>
            <p className="muted">
              {session ? session.user.email || 'Signed in' : isEmployee ? 'Access shifts and attendance' : 'Manage staff, sites, and attendance'}
            </p>
          </div>

          {session ? (
            <div className="session-body">
              <div className="status-row">
                <span className={`dot ${serverVerified ? 'dot-ok' : 'dot-warn'}`} />
                <span>{serverVerified ? 'Session verified' : 'Server verification unavailable'}</span>
              </div>

              {accessError && <p className="notice notice-warn">{accessError}</p>}

              {serverVerified && !emailVerified && (
                <form className="otp-inline-box" onSubmit={e => void handleVerifyInline(e)}>
                  <div className="notice notice-warn" style={{ margin: 0 }}>
                    <span>Verify your email{pendingInvites > 0 ? ` to claim ${pendingInvites} invitation(s)` : ''}.</span>
                    <button type="button" className="inline-link" disabled={submitting} onClick={() => void handleResend()}>Send code</button>
                  </div>
                  <div className="invite-url-row">
                    <input
                      className="otp-input mono"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={loginOtp}
                      onChange={e => setLoginOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="6-digit code"
                    />
                    <button className="btn-primary" type="submit" disabled={submitting || loginOtp.length < 6}>Verify</button>
                  </div>
                </form>
              )}

              {serverVerified && (
                <div className="membership-box">
                  {membershipLoading ? (
                    <div className="loading-row"><LoaderCircle size={15} className="spin" /> Loading access</div>
                  ) : memberships.length > 0 ? (
                    memberships.map(item => (
                      <a
                        className="membership-row"
                        key={item.organization_id}
                        href={orgRolePath(item.slug, item.member_role)}
                        onClick={e => { e.preventDefault(); navigate(orgRolePath(item.slug, item.member_role)) }}
                      >
                        <span>
                          <b>{item.display_name}</b>
                          <small>{item.member_role.replace(/_/g, ' ')} · {item.organization_status}</small>
                        </span>
                        <ArrowRight size={15} />
                      </a>
                    ))
                  ) : (
                    <p className="muted">
                      {isEmployee
                        ? 'No active employee record found. Open the invite link from your organisation.'
                        : 'No workspace membership found yet.'}
                    </p>
                  )}
                </div>
              )}

              <div className="auth-btn-stack">
                {!isEmployee && serverVerified && (
                  <button className="btn-primary full" type="button" onClick={() => navigate('/workspace/create')}>
                    Create workspace <ArrowRight size={15} />
                  </button>
                )}
                <button className="btn-secondary full" type="button" onClick={() => void handleSignOut()} disabled={submitting}>
                  <LogOut size={15} /> Sign out
                </button>
              </div>
            </div>
          ) : !authConfigurationReady ? (
            <p className="notice notice-warn">Authentication is not configured for this deployment.</p>
          ) : (
            <form className="form" onSubmit={e => void handleSignIn(e)}>
              <label className="field">
                <span>Work email</span>
                <input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" />
              </label>
              {!resetMode && (
                <label className="field">
                  <span className="field-row">
                    <span>Password</span>
                    <button type="button" className="inline-link" onClick={() => { setResetMode(true); setError(''); setNotice('') }}>Forgot?</button>
                  </span>
                  <PasswordInput autoComplete="current-password" value={password} onChange={setPassword} placeholder="Enter password" />
                </label>
              )}
              {needsVerify && (
                <div className="otp-inline-box">
                  <label className="field">
                    <span className="field-row">
                      <span>6-digit verification code</span>
                      <button type="button" className="inline-link" disabled={submitting} onClick={() => void handleResend()}>Send new code</button>
                    </span>
                    <div className="invite-url-row">
                      <input
                        className="otp-input mono"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={loginOtp}
                        onChange={e => setLoginOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                      />
                      <button className="btn-primary" type="button" disabled={submitting || loginOtp.length < 6} onClick={e => void handleVerifyInline(e)}>
                        Verify
                      </button>
                    </div>
                  </label>
                </div>
              )}
              <button className="btn-primary full" type="submit" disabled={submitting}>
                {submitting ? <LoaderCircle size={16} className="spin" /> : null}
                {resetMode ? 'Send reset link' : 'Sign in'}
              </button>
              {resetMode && (
                <button className="btn-secondary full" type="button" onClick={() => setResetMode(false)}>Back to sign in</button>
              )}
            </form>
          )}

          {notice && <p className="notice notice-ok" role="status">{notice}</p>}
          {error && <p className="notice notice-err" role="alert">{error}</p>}

          {!session && (
            <div className="auth-links">
              {isEmployee ? (
                <a href="/accept-invite" onClick={e => { e.preventDefault(); navigate('/accept-invite') }}>
                  Have a 6-digit invite code?
                </a>
              ) : (
                <a href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>
                  Register organisation
                </a>
              )}
              <a
                href={isEmployee ? '/workspace' : '/employee'}
                onClick={e => { e.preventDefault(); navigate(isEmployee ? '/workspace' : '/employee') }}
              >
                {isEmployee ? 'Organisation sign in' : 'Employee sign in'}
              </a>
            </div>
          )}

          <div className="card-secure-note"><LockKeyhole size={12} /> <span>Server-verified identity</span></div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function DashboardPage() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/'
  const search = new URLSearchParams(window.location.search)
  const orgRoute = useMemo(() => parseOrgRoute(path), [path])
  const urlOrgId = search.get('organizationId') || ''
  const tabParam = search.get('tab') || ''
  const isEmployeeRoute = path === '/employee/home' || orgRoute?.roleSeg === 'employee'
  const cacheKeyId = orgRoute ? `slug:${orgRoute.slug}` : urlOrgId
  const cached = useMemo(() => (cacheKeyId ? readCachedAccess(cacheKeyId) : null), [cacheKeyId])
  const [status, setStatus] = useState<'checking' | 'allowed' | 'denied'>(() => (cached ? 'allowed' : 'checking'))
  const [membership, setMembership] = useState<Membership | null>(() => cached?.membership ?? null)
  const [userEmail, setUserEmail] = useState(() => cached?.email ?? '')
  const [token, setToken] = useState('')
  const [message, setMessage] = useState('Opening Registafy')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    void preloadWorkspace()
    const verify = async () => {
      if (!authClient || (!urlOrgId && !orgRoute?.slug)) {
        if (active) { setStatus('denied'); setMessage('Select an organisation to continue.') }
        return
      }
      try {
        const sessionResult = await authClient.getSession()
        const sess = sessionResult.data?.session
        const accessToken = sess?.access_token
        const user = sess?.user
        if (!accessToken || !user) {
          if (orgRoute?.slug) {
            // Remember exact deep-link (e.g. ?tab=sites from "Send to phone") across sign-in.
            try { sessionStorage.setItem('registafy_return_to', window.location.pathname + window.location.search) } catch { /* ignore */ }
            navigate(`/o/${encodeURIComponent(orgRoute.slug)}`)
            return
          }
          throw new Error('Sign in required.')
        }
        const portal = isEmployeeRoute ? 'employee' : 'workspace'
        if (active && cached) setToken(accessToken)
        const qs = urlOrgId
          ? `portal=${portal}&organizationId=${encodeURIComponent(urlOrgId)}`
          : `portal=${portal}`
        const accessResponse = await fetch(`/api/portal-access?${qs}`, {
          headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store',
        })
        if (!accessResponse.ok) throw new Error('No active membership for this organisation.')
        const access = await accessResponse.json() as { subject?: string; memberships?: Membership[] }
        if (access.subject && access.subject !== user.id) throw new Error('Identity mismatch.')
        const matched = orgRoute?.slug
          ? access.memberships?.find(item => item.slug.toLowerCase() === orgRoute.slug && (ROLE_SEGMENT[item.member_role] || 'employee') === orgRoute.roleSeg)
            || access.memberships?.find(item => item.slug.toLowerCase() === orgRoute.slug)
          : access.memberships?.find(item => item.organization_id === urlOrgId && item.dashboardPath === path)
        if (!matched) throw new Error('Your role does not permit access to this route.')
        if (matched.organization_status === 'suspended' || matched.organization_status === 'closed') throw new Error('Workspace unavailable.')
        if (!['active', 'trial'].includes(matched.organization_status) && matched.member_role !== 'owner') {
          throw new Error('Workspace is pending activation by the owner.')
        }
        writeCachedAccess(matched, user.email || '')
        const cleanUrl = orgRolePath(matched.slug, matched.member_role, tabParam || undefined)
        if (window.location.pathname + window.location.search !== cleanUrl) {
          window.history.replaceState({}, '', cleanUrl)
        }
        if (active) {
          setMembership(matched)
          setToken(accessToken)
          setUserEmail(user.email || '')
          setStatus('allowed')
        }
      } catch (err) {
        clearCachedAccess()
        if (active) { setStatus('denied'); setMessage(err instanceof Error ? err.message : 'Access denied.') }
      }
    }
    void verify()
    return () => { active = false }
  }, [urlOrgId, orgRoute, path, isEmployeeRoute, cached, tabParam])

  const signOut = async () => {
    if (!authClient) return
    setBusy(true)
    clearCachedAccess()
    const target = orgRoute?.slug
      ? `/o/${encodeURIComponent(orgRoute.slug)}`
      : isEmployeeRoute ? '/employee' : '/workspace'
    try { await authClient.signOut(); navigate(target) }
    finally { setBusy(false) }
  }

  const getFreshToken = async (): Promise<string | null> => {
    if (!authClient) return null
    try {
      const res = await authClient.getSession({ forceFetch: true })
      const fresh = res.data?.session?.access_token ?? null
      if (fresh) setToken(fresh)
      return fresh
    } catch {
      return await getAccessToken()
    }
  }

  if (status === 'allowed' && membership) {
    return (
      <Suspense fallback={<FullPageLoader label="Opening Registafy" />}>
        <WorkspaceApp
          token={token}
          getFreshToken={getFreshToken}
          organizationId={membership.organization_id}
          orgSlug={membership.slug}
          role={membership.member_role as Role}
          orgName={membership.display_name}
          email={userEmail}
          onSignOut={() => void signOut()}
          busy={busy}
        />
      </Suspense>
    )
  }

  if (status === 'checking') {
    return <FullPageLoader label={message} />
  }

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          <div className="auth-state-box">
            <h1>Access denied</h1>
            <p>{message}</p>
            <button className="btn-primary full" onClick={() => navigate(isEmployeeRoute ? '/employee' : '/workspace')}>
              Return to sign in
            </button>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

export default function App() {
  const [locationKey, setLocationKey] = useState(() => window.location.pathname + window.location.search + window.location.hostname)
  useEffect(() => {
    const update = () => setLocationKey(window.location.pathname + window.location.search + window.location.hostname)
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  const page = useMemo(() => resolvePage(window.location.pathname, window.location.hostname), [locationKey])
  if (page === 'privacy') return <PrivacyPage />
  if (page === 'capture-location') {
    return (
      <Suspense fallback={<FullPageLoader label="Opening location capture" />}>
        <LocationCapturePage />
      </Suspense>
    )
  }
  if (page === 'accept-invite') return <AcceptInvitePage />
  if (page === 'employee-invite-only') return <EmployeeInviteOnlyPage />
  if (page === 'workspace-create') return <WorkspaceCreatePage />
  if (page === 'workspace-signup') return <OrgSignUpPage />
  if (page === 'workspace-login') return <LoginPage portal="workspace" />
  if (page === 'employee-login') return <LoginPage portal="employee" />
  if (page === 'org-login') {
    const slug = parseOrgRoute(window.location.pathname)?.slug
    return <LoginPage portal="any" targetSlug={slug} />
  }
  if (page === 'dashboard') return <DashboardPage />
  return <HomePage />
}
