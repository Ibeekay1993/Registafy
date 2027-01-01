import { FormEvent, useEffect, useMemo, useState } from 'react'
import {
  ArrowRight,
  Building2,
  CircleUserRound,
  Fingerprint,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  MapPin,
  ShieldCheck,
} from 'lucide-react'
import {
  authClient,
  authConfigurationReady,
  getAccessToken,
  registerAccount,
  requestPasswordReset,
  resendVerificationEmail,
} from './auth-client'
import { WorkspaceApp, type Role } from './workspace'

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
  | 'employee-signup'
  | 'dashboard'

function resolvePage(pathname: string, hostname: string): Page {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/workspace/create') return 'workspace-create'
  if (path === '/workspace/sign-up' || path === '/workspace/signup' || path === '/workspace/register') return 'workspace-signup'
  if (path === '/employee/sign-up' || path === '/employee/signup' || path === '/sign-up' || path === '/signup') return 'employee-signup'
  if (path === '/workspace' || path === '/workspace/login') return 'workspace-login'
  if (path === '/employee' || path === '/employee/login') return 'employee-login'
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
      <span className="brand-mark">r<span>.</span></span>
      <span className="brand-name">Registafy</span>
    </a>
  )
}

function EntryHeader() {
  return (
    <header className="site-header">
      <Brand />
      <nav className="header-nav" aria-label="Primary">
        <a href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>Organisation</a>
        <a href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>Employee</a>
        <a className="header-cta" href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>Get started</a>
      </nav>
    </header>
  )
}

function Footer() {
  return (
    <footer className="site-footer">
      <span>Registafy</span>
      <span>© {new Date().getFullYear()}</span>
    </footer>
  )
}

function HomePage() {
  return (
    <div className="page">
      <EntryHeader />
      <main className="hero">
        <div className="hero-copy">
          <h1>Attendance and team operations, verified on the server</h1>
          <p className="hero-lead">
            Manage shifts, sites, device check-ins, and biometric verification across every role from one workspace.
          </p>
          <div className="hero-actions">
            <a className="btn-primary" href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>
              Create organisation <ArrowRight size={16} />
            </a>
            <a className="btn-secondary" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
              Employee sign in
            </a>
          </div>

          <div className="hero-facts">
            <div><MapPin size={16} strokeWidth={1.6} /><span>Site geofence checks</span></div>
            <div><Fingerprint size={16} strokeWidth={1.6} /><span>Fingerprint and Face ID</span></div>
            <div><ShieldCheck size={16} strokeWidth={1.6} /><span>Append-only audit log</span></div>
          </div>
        </div>

        <section className="portal-card" aria-label="Portal access">
          <a className="portal-row" href="/workspace" onClick={e => { e.preventDefault(); navigate('/workspace') }}>
            <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
            <span className="portal-row-text">
              <b>Organisation workspace</b>
              <small>Owners, admins, HR, supervisors, auditors</small>
            </span>
            <ArrowRight size={16} />
          </a>

          <a className="portal-row" href="/employee" onClick={e => { e.preventDefault(); navigate('/employee') }}>
            <span className="portal-row-icon"><CircleUserRound size={18} strokeWidth={1.6} /></span>
            <span className="portal-row-text">
              <b>Employee portal</b>
              <small>Clock in, shifts, attendance history</small>
            </span>
            <ArrowRight size={16} />
          </a>

          <div className="portal-card-foot">
            <span>New employee?</span>
            <a href="/employee/sign-up" onClick={e => { e.preventDefault(); navigate('/employee/sign-up') }}>Create account</a>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}

function SignUpPage({ mode }: { mode: 'organisation' | 'employee' }) {
  const isOrg = mode === 'organisation'
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [resending, setResending] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [complete, setComplete] = useState(false)

  const callbackPath = isOrg ? '/workspace/create' : '/employee'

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
        callbackURL: `${window.location.origin}${callbackPath}`,
      })
      if (!res.ok) {
        setError(res.error)
        return
      }
      setPassword('')
      setConfirmPassword('')
      if (res.hasSession) {
        navigate(callbackPath)
        return
      }
      setComplete(true)
      setMessage(`Check ${email.trim().toLowerCase()} for a verification link, then sign in.`)
    } catch (err) {
      setError(err instanceof Error ? err.message.slice(0, 200) : 'Unexpected registration error.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleResend = async () => {
    setResending(true); setError('')
    try {
      const res = await resendVerificationEmail(email, `${window.location.origin}${callbackPath}`)
      if (!res.ok) setError(res.error)
      else setMessage(`Verification email resent to ${email.trim().toLowerCase()}.`)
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
            <span className="portal-row-icon">{isOrg ? <Building2 size={18} strokeWidth={1.6} /> : <CircleUserRound size={18} strokeWidth={1.6} />}</span>
            <h1 id="signup-title">{isOrg ? 'Register organisation' : 'Create employee account'}</h1>
            <p className="muted">
              {isOrg ? 'Create an owner account, then set up your workspace' : 'Use the work email invited by your organisation'}
            </p>
          </div>

          {complete ? (
            <div className="auth-state-box">
              <div className="status-row"><span className="dot dot-ok" /><b>Verification sent</b></div>
              <p>{message}</p>
              <div className="auth-btn-stack">
                <button className="btn-primary full" type="button" onClick={() => navigate(isOrg ? '/workspace' : '/employee')}>
                  Continue to sign in <ArrowRight size={16} />
                </button>
                <button className="btn-secondary full" type="button" disabled={resending} onClick={() => void handleResend()}>
                  {resending ? <LoaderCircle size={15} className="spin" /> : null} Resend email
                </button>
              </div>
            </div>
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
                <input type="password" autoComplete="new-password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} placeholder="At least 8 characters" />
              </label>
              <label className="field">
                <span>Confirm password</span>
                <input type="password" autoComplete="new-password" required minLength={8} value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} placeholder="Repeat password" />
              </label>
              <button className="btn-primary full" type="submit" disabled={submitting}>
                {submitting ? <><LoaderCircle size={16} className="spin" /> Creating account</> : isOrg ? 'Create owner account' : 'Create account'}
              </button>
            </form>
          )}

          {error && <p className="notice notice-err" role="alert">{error}</p>}

          <div className="auth-links">
            <a href={isOrg ? '/workspace' : '/employee'} onClick={e => { e.preventDefault(); navigate(isOrg ? '/workspace' : '/employee') }}>
              Already have an account? Sign in
            </a>
            {isOrg ? (
              <a href="/employee/sign-up" onClick={e => { e.preventDefault(); navigate('/employee/sign-up') }}>Joining as employee?</a>
            ) : (
              <a href="/workspace/sign-up" onClick={e => { e.preventDefault(); navigate('/workspace/sign-up') }}>Setting up an organisation?</a>
            )}
          </div>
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
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState(false)

  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        const token = await getAccessToken()
        if (active) setSignedIn(Boolean(token))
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
    setError('')
    const token = await getAccessToken()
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
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; organizationId?: string }
      if (!response.ok || !payload.ok || !payload.organizationId) {
        setError(payload.error || 'Could not create workspace.')
        return
      }
      setCreated(true)
      navigate(`/app/owner?organizationId=${encodeURIComponent(payload.organizationId)}`)
    } catch {
      setError('Network error while creating workspace.')
    } finally {
      setSubmitting(false)
    }
  }

  const updateDisplayName = (value: string) => {
    setDisplayName(value)
    const prevAuto = displayName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
    if (!slug || slug === prevAuto) {
      setSlug(value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48))
    }
  }

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          <div className="auth-card-head">
            <span className="portal-row-icon"><Building2 size={18} strokeWidth={1.6} /></span>
            <h1>New workspace</h1>
            <p className="muted">You will be assigned as owner</p>
          </div>

          {checking ? (
            <div className="loading-row"><LoaderCircle size={16} className="spin" /> Checking session</div>
          ) : !signedIn ? (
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
                <select value={timezone} onChange={e => setTimezone(e.target.value)}>
                  <option value="Africa/Lagos">Africa/Lagos (WAT)</option>
                  <option value="Etc/UTC">UTC</option>
                  <option value="Europe/London">Europe/London</option>
                  <option value="America/New_York">America/New_York</option>
                </select>
              </label>
              <button className="btn-primary full" type="submit" disabled={submitting || created}>
                {submitting ? <><LoaderCircle size={16} className="spin" /> Creating</> : 'Create workspace'}
              </button>
            </form>
          )}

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

function LoginPage({ portal }: { portal: Portal }) {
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
  const [pendingInvites, setPendingInvites] = useState(0)
  const [memberships, setMemberships] = useState<Membership[]>([])
  const [membershipLoading, setMembershipLoading] = useState(false)
  const [accessError, setAccessError] = useState('')

  const verifyServerIdentity = async (token: string, expectedSubject: string) => {
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'omit',
      cache: 'no-store',
    })
    if (!response.ok) return false
    const result = await response.json().catch(() => null) as { authenticated?: boolean; subject?: string } | null
    return result?.authenticated === true && result.subject === expectedSubject
  }

  const loadMemberships = async (token: string) => {
    setMembershipLoading(true); setAccessError('')
    try {
      const response = await fetch(`/api/portal-access?portal=${portal}`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'omit',
        cache: 'no-store',
      })
      const result = await response.json().catch(() => ({})) as {
        ok?: boolean
        error?: string
        emailVerified?: boolean
        pendingUnverifiedInvitations?: number
        memberships?: Membership[]
      }
      if (!response.ok) {
        setMemberships([])
        setAccessError(result.error || 'Could not load organisation access.')
        return
      }
      setEmailVerified(result.emailVerified !== false)
      setPendingInvites(Number(result.pendingUnverifiedInvitations ?? 0))
      setMemberships(Array.isArray(result.memberships) ? result.memberships : [])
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
        const [result, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        if (!active) return
        const next = userResult.data?.user ? { user: userResult.data.user } as AuthSession : null
        setSession(next)
        const token = result.data?.session?.access_token
        if (next && token) {
          const verified = await verifyServerIdentity(token, next.user.id)
          if (!active) return
          setServerVerified(verified)
          if (verified) await loadMemberships(token)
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
        setError(result.error.message || 'Invalid email or password.')
        return
      }
      const [current, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
      const next = userResult.data?.user ? { user: userResult.data.user } as AuthSession : null
      setSession(next)
      const token = current.data?.session?.access_token
      const verified = next && token ? await verifyServerIdentity(token, next.user.id) : false
      setServerVerified(verified)
      if (verified && token) await loadMemberships(token)
      else setMemberships([])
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
    setSubmitting(true); setError('')
    try {
      const res = await resendVerificationEmail(target, `${window.location.origin}/${isEmployee ? 'employee' : 'workspace'}`)
      if (!res.ok) setError(res.error)
      else setNotice(`Verification email sent to ${target}.`)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSignOut = async () => {
    if (!authClient) return
    setSubmitting(true)
    try {
      await authClient.signOut()
      setSession(null)
      setServerVerified(false)
      setMemberships([])
      setAccessError('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card" aria-labelledby="login-title">
          <div className="auth-card-head">
            <span className="portal-row-icon">{isEmployee ? <CircleUserRound size={18} strokeWidth={1.6} /> : <Building2 size={18} strokeWidth={1.6} />}</span>
            <h1 id="login-title">{session ? 'Select workspace' : isEmployee ? 'Employee sign in' : 'Organisation sign in'}</h1>
            <p className="muted">
              {session ? session.user.email || 'Signed in' : isEmployee ? 'Access shifts and attendance' : 'Manage staff, sites, and attendance'}
            </p>
          </div>

          {loading ? (
            <div className="loading-row"><LoaderCircle size={16} className="spin" /> Checking session</div>
          ) : session ? (
            <div className="session-body">
              <div className="status-row">
                <span className={`dot ${serverVerified ? 'dot-ok' : 'dot-warn'}`} />
                <span>{serverVerified ? 'Session verified' : 'Server verification unavailable'}</span>
              </div>

              {accessError && <p className="notice notice-warn">{accessError}</p>}

              {serverVerified && !emailVerified && (
                <div className="notice notice-warn">
                  <span>Email not verified yet{pendingInvites > 0 ? ` — ${pendingInvites} pending invitation(s)` : ''}.</span>
                  <button type="button" className="inline-link" disabled={submitting} onClick={() => void handleResend()}>Resend link</button>
                </div>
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
                        href={`${item.dashboardPath}?organizationId=${encodeURIComponent(item.organization_id)}`}
                        onClick={e => { e.preventDefault(); navigate(`${item.dashboardPath}?organizationId=${encodeURIComponent(item.organization_id)}`) }}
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
                        ? 'No active employee record found for this email. Ask your HR admin to add you.'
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
                  <input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter password" />
                </label>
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
              <a
                href={isEmployee ? '/employee/sign-up' : '/workspace/sign-up'}
                onClick={e => { e.preventDefault(); navigate(isEmployee ? '/employee/sign-up' : '/workspace/sign-up') }}
              >
                {isEmployee ? 'Create employee account' : 'Register organisation'}
              </a>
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
  const [status, setStatus] = useState<'checking' | 'allowed' | 'denied'>('checking')
  const [membership, setMembership] = useState<Membership | null>(null)
  const [userEmail, setUserEmail] = useState('')
  const [token, setToken] = useState('')
  const [message, setMessage] = useState('Verifying access')
  const [busy, setBusy] = useState(false)
  const path = window.location.pathname.replace(/\/+$/, '') || '/'
  const organizationId = new URLSearchParams(window.location.search).get('organizationId') || ''
  const isEmployeeRoute = path === '/employee/home'

  useEffect(() => {
    let active = true
    const verify = async () => {
      if (!authClient || !organizationId) {
        if (active) { setStatus('denied'); setMessage('Select an organisation to continue.') }
        return
      }
      try {
        const [sessionResult, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        const accessToken = sessionResult.data?.session?.access_token
        const user = userResult.data?.user
        if (!accessToken || !user) throw new Error('Sign in required.')
        const identityResponse = await fetch('/api/auth/session', { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' })
        if (!identityResponse.ok) throw new Error('Identity could not be verified.')
        const identity = await identityResponse.json() as { authenticated?: boolean; subject?: string }
        if (identity.authenticated !== true || identity.subject !== user.id) throw new Error('Identity mismatch.')
        const portal = isEmployeeRoute ? 'employee' : 'workspace'
        const accessResponse = await fetch(`/api/portal-access?portal=${portal}&organizationId=${encodeURIComponent(organizationId)}`, {
          headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store',
        })
        if (!accessResponse.ok) throw new Error('No active membership for this organisation.')
        const access = await accessResponse.json() as { memberships?: Membership[] }
        const matched = access.memberships?.find(item => item.organization_id === organizationId && item.dashboardPath === path)
        if (!matched) throw new Error('Your role does not permit access to this route.')
        if (matched.organization_status === 'suspended' || matched.organization_status === 'closed') throw new Error('Workspace unavailable.')
        if (!['active', 'trial'].includes(matched.organization_status) && matched.member_role !== 'owner') {
          throw new Error('Workspace is pending activation by the owner.')
        }
        if (active) {
          setMembership(matched)
          setToken(accessToken)
          setUserEmail(user.email || '')
          setStatus('allowed')
        }
      } catch (err) {
        if (active) { setStatus('denied'); setMessage(err instanceof Error ? err.message : 'Access denied.') }
      }
    }
    void verify()
    return () => { active = false }
  }, [organizationId, path, isEmployeeRoute])

  const signOut = async () => {
    if (!authClient) return
    setBusy(true)
    try { await authClient.signOut(); navigate(isEmployeeRoute ? '/employee' : '/workspace') }
    finally { setBusy(false) }
  }

  if (status === 'allowed' && membership) {
    return (
      <WorkspaceApp
        token={token}
        organizationId={organizationId}
        role={membership.member_role as Role}
        orgName={membership.display_name}
        email={userEmail}
        onSignOut={() => void signOut()}
        busy={busy}
      />
    )
  }

  return (
    <div className="page">
      <EntryHeader />
      <main className="auth-wrap">
        <section className="auth-card">
          {status === 'checking' ? (
            <div className="loading-row"><LoaderCircle size={16} className="spin" /> {message}</div>
          ) : (
            <div className="auth-state-box">
              <h1>Access denied</h1>
              <p>{message}</p>
              <button className="btn-primary full" onClick={() => navigate(isEmployeeRoute ? '/employee' : '/workspace')}>
                Return to sign in
              </button>
            </div>
          )}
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
  if (page === 'workspace-create') return <WorkspaceCreatePage />
  if (page === 'workspace-signup') return <SignUpPage mode="organisation" />
  if (page === 'employee-signup') return <SignUpPage mode="employee" />
  if (page === 'workspace-login') return <LoginPage portal="workspace" />
  if (page === 'employee-login') return <LoginPage portal="employee" />
  if (page === 'dashboard') return <DashboardPage />
  return <HomePage />
}
