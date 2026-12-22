import { FormEvent, useEffect, useMemo, useState } from 'react'
import { ArrowRight, Building2, CheckCircle2, CircleUserRound, LockKeyhole, ShieldCheck, Users, Workflow, LogOut, LoaderCircle, BriefcaseBusiness } from 'lucide-react'
import { authClient, authConfigurationReady, registrationAuthClient } from './auth-client'

type AuthSession = { user: { id: string; name?: string | null; email?: string | null } }
type Portal = 'workspace' | 'employee'
type Membership = { organization_id: string; display_name: string; slug: string; member_role: string; organization_status: string; dashboardPath: string }
type Page = 'home' | 'workspace-login' | 'workspace-create' | 'workspace-signup' | 'employee-login' | 'dashboard'

const capabilities = [
  { icon: Users, title: 'People operations', detail: 'Bring teams, roles and workforce records into one organised workspace.' },
  { icon: Workflow, title: 'Attendance workflows', detail: 'Build a clearer view of time, shifts and operational activity.' },
  { icon: ShieldCheck, title: 'Accountable access', detail: 'Keep organisation access structured around roles and responsibilities.' },
]

function resolvePage(pathname: string, hostname: string): Page {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/workspace/create') return 'workspace-create'
  if (path === '/workspace/sign-up' || path === '/workspace/signup' || path === '/workspace/register') return 'workspace-signup'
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
  return <a className="entry-brand" href="/" onClick={event => { event.preventDefault(); navigate('/') }} aria-label="Registafy home">
    <span className="entry-brand-mark">r<span>.</span></span>
    <span className="entry-brand-word">registafy<small>WORKFORCE MANAGEMENT</small></span>
  </a>
}

function EntryHeader() {
  return <header className="entry-header">
    <Brand />
    <div className="entry-header-right"><span className="entry-secure-label"><LockKeyhole size={14} /> Secure access</span></div>
  </header>
}

function Footer() {
  return <footer className="entry-footer"><span>© {new Date().getFullYear()} REGISTAFY</span><span>Workforce, in rhythm.</span></footer>
}

function HomePage() {
  return <main className="entry-page">
    <EntryHeader />
    <section className="entry-layout portal-layout">
      <div className="entry-story">
        <div className="entry-kicker"><span /> WORKFORCE, IN RHYTHM</div>
        <h1>Bring your people and operations <em>into sync.</em></h1>
        <p className="entry-intro">A considered workspace for managing teams, attendance and the everyday work that keeps your organisation moving.</p>
        <div className="entry-capabilities">
          {capabilities.map(({ icon: Icon, title, detail }) => <div className="entry-capability" key={title}>
            <span className="entry-capability-icon"><Icon size={18} strokeWidth={1.8} /></span>
            <span><b>{title}</b><small>{detail}</small></span>
          </div>)}
        </div>
        <div className="entry-trust-note"><ShieldCheck size={16} /><span>Designed for clear accountability across every team.</span></div>
      </div>
      <section className="access-panel portal-panel" aria-labelledby="portal-title">
        <span className="access-eyebrow">CHOOSE YOUR ACCESS</span>
        <h2 id="portal-title">Where would you like to go?</h2>
        <p className="access-description">Use the portal that matches your work in the organisation.</p>
        <a className="portal-choice" href="/workspace" onClick={event => { event.preventDefault(); navigate('/workspace') }}>
          <span className="portal-choice-icon"><Building2 size={21} /></span>
          <span><b>Organisation workspace</b><small>For owners, administrators, HR, supervisors and auditors.</small></span>
          <ArrowRight size={18} />
        </a>
        <a className="portal-choice" href="/employee" onClick={event => { event.preventDefault(); navigate('/employee') }}>
          <span className="portal-choice-icon"><CircleUserRound size={21} /></span>
          <span><b>Employee portal</b><small>For employees accessing attendance and personal work information.</small></span>
          <ArrowRight size={18} />
        </a>
        <div className="portal-create">
          <span>Representing an organisation?</span>
          <a href="/workspace/sign-up" onClick={event => { event.preventDefault(); navigate('/workspace/sign-up') }}>Register your organisation <ArrowRight size={14} /></a>
        </div>
        <div className="access-footer"><span><LockKeyhole size={13} /> One secure identity system</span><span>REGISTAFY</span></div>
      </section>
    </section>
    <Footer />
  </main>
}

function WorkspaceCreatePage() {
  const [signedIn, setSignedIn] = useState(false)
  const [checking, setChecking] = useState(true)
  const [legalName, setLegalName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [timezone, setTimezone] = useState('Africa/Lagos')
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [created, setCreated] = useState(false)

  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        if (!authClient) return
        const result = await authClient.getSession()
        if (active) setSignedIn(Boolean(result.data?.session?.access_token))
      } catch { if (active) setSignedIn(false) }
      finally { if (active) setChecking(false) }
    }
    void check()
    return () => { active = false }
  }, [])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setMessage('')
    if (!authClient) { setMessage('Secure sign-in is not configured.'); return }
    setSubmitting(true)
    try {
      const result = await authClient.getSession()
      const token = result.data?.session?.access_token
      if (!token) { setSignedIn(false); setMessage('Sign in before creating an organisation workspace.'); return }
      const response = await fetch('/api/portal-access', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({ legalName, displayName, slug, timezone }),
      })
      const payload = await response.json() as { ok?: boolean; error?: string; organizationId?: string }
      if (!response.ok || !payload.ok || !payload.organizationId) {
        setMessage(payload.error || 'Workspace creation is not available yet. Please try again later.')
        return
      }
      setCreated(true)
      navigate(`/app/owner?organizationId=${encodeURIComponent(payload.organizationId)}`)
    } catch { setMessage('We could not complete workspace creation. Please try again.') }
    finally { setSubmitting(false) }
  }

  const updateDisplayName = (value: string) => {
    setDisplayName(value)
    if (!slug || slug === displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')) {
      setSlug(value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48))
    }
  }

  return <main className="entry-page">
    <EntryHeader />
    <section className="single-panel-wrap">
      <section className="access-panel onboarding-panel">
        <div className="access-panel-top"><div className="access-icon"><Building2 size={22} /></div><span className="access-eyebrow">ORGANISATION ONBOARDING</span></div>
        <div className="entry-kicker"><span /> START WITH YOUR ORGANISATION</div>
        <h1 className="onboarding-title">Create your REGISTAFY workspace.</h1>
        <p className="access-description">Set up a private organisation space for your people, locations, schedules and attendance operations.</p>
        <div className="access-divider" />
        {checking ? <div className="auth-loading"><LoaderCircle size={18} className="spin"/> Checking your account…</div> : !signedIn ? <>
          <div className="provisioning-state"><span className="access-state-indicator"/><div><b>Sign in to continue</b><p>Workspace creation is tied to a verified Neon account. Your account will become the first owner only after the server confirms the request.</p></div></div>
          <a className="auth-submit auth-submit-link" href="/workspace" onClick={event => { event.preventDefault(); navigate('/workspace') }}>Sign in to create a workspace <ArrowRight size={15}/></a>
          <a className="text-link" href="/workspace/sign-up" onClick={event => { event.preventDefault(); navigate('/workspace/sign-up') }}>New organisation? Register an owner account</a>
        </> : <form className="auth-form workspace-form" onSubmit={submit}>
          <label htmlFor="legal-name">Registered organisation name</label>
          <input id="legal-name" required minLength={2} maxLength={200} value={legalName} onChange={event => setLegalName(event.target.value)} placeholder="Your organisation's legal name"/>
          <label htmlFor="display-name">Workspace display name</label>
          <input id="display-name" required minLength={2} maxLength={120} value={displayName} onChange={event => updateDisplayName(event.target.value)} placeholder="How your team knows the organisation"/>
          <label htmlFor="workspace-slug">Workspace address</label>
          <div className="slug-input-wrap"><input id="workspace-slug" required minLength={3} maxLength={48} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value={slug} onChange={event => setSlug(event.target.value.toLowerCase())}/><span>.registafy</span></div>
          <label htmlFor="workspace-timezone">Organisation timezone</label>
          <select id="workspace-timezone" value={timezone} onChange={event => setTimezone(event.target.value)}><option value="Africa/Lagos">Africa/Lagos (WAT)</option><option value="Etc/UTC">UTC</option><option value="Europe/London">Europe/London</option><option value="America/New_York">America/New_York</option></select>
          <div className="access-guidance"><ShieldCheck size={16}/><span>The server verifies your account and assigns the initial owner membership. Workspace addresses must be unique.</span></div>
          <button className="auth-submit" type="submit" disabled={submitting || created}>{submitting ? <><LoaderCircle size={16} className="spin"/> Creating workspace…</> : 'Create workspace securely'}</button>
        </form>}
        {message && <p className="auth-message" role="status">{message}</p>}
        <a className="text-link" href="/workspace" onClick={event => { event.preventDefault(); navigate('/workspace') }}>Already have a workspace? Sign in</a>
        <div className="access-footer"><span><LockKeyhole size={13}/> Private organisation setup</span><span>REGISTAFY</span></div>
      </section>
    </section>
    <Footer />
  </main>
}


function WorkspaceSignUpPage() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [complete, setComplete] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setMessage('')
    if (!registrationAuthClient || !authConfigurationReady) {
      setMessage('Secure account registration is not configured for this deployment.')
      return
    }
    if (password.length < 8) {
      setMessage('Use a password with at least 8 characters.')
      return
    }
    if (password !== confirmPassword) {
      setMessage('The passwords do not match.')
      return
    }
    setSubmitting(true)
    try {
      const result = await registrationAuthClient.signUp.email({
        email: email.trim().toLowerCase(),
        password,
        name: name.trim(),
      })
      if (result.error) {
        const detail = result.error.message || 'We could not create your account.'
        setMessage(/already exists|already registered|user already/i.test(detail)
          ? 'An account may already exist for this email. Try signing in instead, or use the password reset option.'
          : detail)
        return
      }
      setComplete(true)
      setPassword('')
      setConfirmPassword('')
      const sessionResult = await authClient?.getSession()
      if (sessionResult?.data?.session?.access_token) {
        navigate('/workspace/create')
        return
      }
      setMessage('Your account was created. If email verification is enabled, open the verification email first. Then sign in to create your organisation workspace.')
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unexpected registration error.'
      setMessage(detail.slice(0, 240))
    } finally {
      setSubmitting(false)
    }
  }

  return <main className="entry-page">
    <EntryHeader />
    <section className="single-panel-wrap">
      <section className="access-panel login-panel" aria-labelledby="signup-title">
        <div className="access-panel-top">
          <div className="access-icon"><Building2 size={22}/></div>
          <span className="access-eyebrow">ORGANISATION REGISTRATION</span>
        </div>
        <h1 className="onboarding-title" id="signup-title">Create your organisation account.</h1>
        <p className="access-description">Register as the organisation owner. You will create your organisation workspace after your email identity is verified.</p>
        <div className="access-divider"/>
        {complete ? <div className="provisioning-state"><span className="access-state-indicator"/><div><b>Account registration submitted</b><p>{message || 'Continue to your organisation workspace setup.'}</p></div></div> : <form className="auth-form" onSubmit={submit}>
          <label htmlFor="signup-name">Your full name</label>
          <input id="signup-name" autoComplete="name" required minLength={2} maxLength={120} value={name} onChange={event => setName(event.target.value)} placeholder="Full name"/>
          <label htmlFor="signup-email">Work email</label>
          <input id="signup-email" type="email" autoComplete="email" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} placeholder="you@organisation.com"/>
          <label htmlFor="signup-password">Password</label>
          <input id="signup-password" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={event => setPassword(event.target.value)} placeholder="At least 8 characters"/>
          <label htmlFor="signup-confirm">Confirm password</label>
          <input id="signup-confirm" type="password" autoComplete="new-password" required minLength={8} value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} placeholder="Enter password again"/>
          <div className="access-guidance"><ShieldCheck size={16}/><span>Creating an account does not grant access to an organisation. The first owner role is assigned only when the server successfully provisions your workspace.</span></div>
          <button className="auth-submit" type="submit" disabled={submitting}>{submitting ? <><LoaderCircle size={16} className="spin"/> Creating account…</> : 'Create organisation account'}</button>
        </form>}
        {message && !complete && <p className="auth-message" role="status">{message}</p>}
        {complete && <button className="auth-submit" type="button" onClick={() => navigate('/workspace')}>Continue to sign in <ArrowRight size={15}/></button>}
        <a className="text-link" href="/workspace" onClick={event => { event.preventDefault(); navigate('/workspace') }}>Already registered? Sign in</a>
        <div className="access-footer"><span><LockKeyhole size={13}/> Secure owner registration</span><span>REGISTAFY</span></div>
      </section>
    </section>
    <Footer/>
  </main>
}

function LoginPage({ portal }: { portal: Portal }) {
  const isEmployee = portal === 'employee'
  const [session, setSession] = useState<AuthSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('')
  const [serverVerified, setServerVerified] = useState(false)
  const [memberships, setMemberships] = useState<Membership[]>([])
  const [membershipLoading, setMembershipLoading] = useState(false)

  const verifyServerIdentity = async (token: string, expectedSubject: string) => {
    if (!authClient || !token) return false
    const response = await fetch('/api/auth/session', { method: 'GET', headers: { Authorization: `Bearer ${token}` }, credentials: 'omit', cache: 'no-store' })
    if (!response.ok) return false
    const result: unknown = await response.json()
    return typeof result === 'object' && result !== null && 'authenticated' in result && result.authenticated === true && 'subject' in result && result.subject === expectedSubject
  }

  const loadMemberships = async (token: string) => {
    setMembershipLoading(true)
    try {
      const response = await fetch(`/api/portal-access?portal=${portal}`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'omit',
        cache: 'no-store',
      })
      if (!response.ok) { setMemberships([]); return }
      const result = await response.json() as { memberships?: Membership[] }
      setMemberships(Array.isArray(result.memberships) ? result.memberships : [])
    } catch { setMemberships([]) }
    finally { setMembershipLoading(false) }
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
          setServerVerified(verified)
          if (verified) await loadMemberships(token)
        }
      } catch {
        if (active) setMessage('We could not check your sign-in session. Please try again.')
      } finally { if (active) setLoading(false) }
    }
    void loadSession()
    return () => { active = false }
  }, [])

  const handleSignIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!authClient) return
    setSubmitting(true); setMessage('')
    try {
      const result = await authClient.signInWithPassword({ email: email.trim(), password })
      if (result.error) setMessage(result.error.message || 'Sign-in was unsuccessful. Check your details and try again.')
      else {
        const [current, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        const next = userResult.data?.user ? { user: userResult.data.user } as AuthSession : null
        setSession(next)
        const token = current.data?.session?.access_token
        const verified = next && token ? await verifyServerIdentity(token, next.user.id) : false
        setServerVerified(verified)
        if (verified && token) await loadMemberships(token)
        else setMemberships([])
        setPassword('')
      }
    } catch { setMessage('We could not complete sign-in. Please try again.') }
    finally { setSubmitting(false) }
  }

  const handleSignOut = async () => {
    if (!authClient) return
    setSubmitting(true)
    try { await authClient.signOut(); setSession(null); setServerVerified(false); setMemberships([]); setMessage('You have been signed out.') }
    catch { setMessage('Sign-out could not be completed. Please try again.') }
    finally { setSubmitting(false) }
  }

  return <main className="entry-page">
    <EntryHeader />
    <section className="single-panel-wrap">
      <section className="access-panel login-panel" aria-labelledby="access-title">
        <div className="access-panel-top">
          <div className="access-icon">{isEmployee ? <CircleUserRound size={22} /> : <BriefcaseBusiness size={22} />}</div>
          <span className="access-eyebrow">{isEmployee ? 'EMPLOYEE PORTAL' : 'ORGANISATION WORKSPACE'}</span>
        </div>
        {loading ? <div className="auth-loading"><LoaderCircle size={20} className="spin" /> Checking your secure session…</div> : session ? <>
          <h2 id="access-title">Identity recognised</h2>
          <p className="access-description">Signed in as {session.user.email || session.user.name || 'your account'}.</p>
          <div className="access-divider" />
          <div className="provisioning-state"><span className="access-state-indicator" /><div>
            <b>{serverVerified ? 'Identity verified by REGISTAFY' : 'Server verification is incomplete'}</b>
            <p>{serverVerified ? `Your identity is verified. ${isEmployee ? 'Employee membership' : 'Organisation membership and role'} must still be checked before a dashboard can be opened.` : 'Your session is not authorised for portal access until server verification succeeds.'}</p>
          </div></div>
          <div className="access-guidance"><CheckCircle2 size={16} /><span>Signing in does not assign a role. REGISTAFY confirms active organisation membership before offering dashboard access.</span></div>
          {serverVerified && <div className="membership-list">
            <b className="membership-heading">{membershipLoading ? 'Checking your access…' : memberships.length ? 'Your authorised access' : 'No active portal membership found'}</b>
            {memberships.map(item => <div className="membership-item" key={item.organization_id}>
              <span><b>{item.display_name}</b><small>{item.member_role.replace('_', ' ')} · {item.organization_status}</small></span>
              <a href={`${item.dashboardPath}?organizationId=${encodeURIComponent(item.organization_id)}`}>{item.member_role === 'employee' ? 'Employee access' : 'Open workspace'} <ArrowRight size={14} /></a>
            </div>)}
            {!membershipLoading && memberships.length === 0 && <p className="membership-empty">{isEmployee ? 'Ask your organisation administrator to activate your employee account.' : 'You do not yet have an active organisation membership. If you are setting up an organisation, start workspace creation.'}</p>}
            {!isEmployee && !membershipLoading && <a className="text-link" href="/workspace/create" onClick={event => { event.preventDefault(); navigate('/workspace/create') }}>Create a workspace</a>}
          </div>}
          <button className="auth-submit auth-secondary" type="button" onClick={handleSignOut} disabled={submitting}><LogOut size={16} /> {submitting ? 'Please wait…' : 'Sign out'}</button>
        </> : <>
          <h2 id="access-title">{isEmployee ? 'Your workday, in one place.' : 'Welcome to your workspace.'}</h2>
          <p className="access-description">{isEmployee ? 'Sign in with the account activated by your organisation.' : 'Sign in with the account provided to you by your organisation.'}</p>
          <div className="access-divider" />
          {!authConfigurationReady ? <div className="auth-notice">Secure sign-in is not configured for this deployment. Please contact your REGISTAFY administrator.</div> : <form className="auth-form" onSubmit={handleSignIn}>
            <label htmlFor="email">Work email</label>
            <input id="email" type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} placeholder="you@organisation.com" />
            <label htmlFor="password">Password</label>
            <input id="password" type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} placeholder="Enter your password" />
            <button className="auth-submit" type="submit" disabled={submitting}>{submitting ? <><LoaderCircle size={16} className="spin" /> Signing in…</> : 'Sign in securely'}</button>
          </form>}
          {!isEmployee && <a className="text-link" href="/workspace/sign-up" onClick={event => { event.preventDefault(); navigate('/workspace/sign-up') }}>New organisation? Create an owner account</a>}
          {message && <p className="auth-message" role="status">{message}</p>}
          <div className="access-guidance"><ShieldCheck size={16} /><span>{isEmployee ? 'Only an active employee membership can open the employee portal.' : 'Only an authorised organisation membership can open workspace tools.'} Your role is confirmed by REGISTAFY, not selected here.</span></div>
        </>}
        <div className="access-footer"><span><LockKeyhole size={13} /> Secure {isEmployee ? 'employee' : 'organisation'} access</span><a href={isEmployee ? '/workspace' : '/employee'} onClick={event => { event.preventDefault(); navigate(isEmployee ? '/workspace' : '/employee') }}>{isEmployee ? 'Organisation sign in' : 'Employee sign in'}</a></div>
      </section>
    </section>
    <Footer />
  </main>
}


function DashboardPage() {
  const [status, setStatus] = useState<'checking' | 'allowed' | 'denied'>('checking')
  const [membership, setMembership] = useState<Membership | null>(null)
  const [userEmail, setUserEmail] = useState('')
  const [message, setMessage] = useState('Verifying your organisation membership and role…')
  const [busy, setBusy] = useState(false)
  const path = window.location.pathname
  const organizationId = new URLSearchParams(window.location.search).get('organizationId') || ''
  const isEmployeeRoute = path === '/employee/home'

  useEffect(() => {
    let active = true
    const verify = async () => {
      if (!authClient || !organizationId) {
        if (active) { setStatus('denied'); setMessage('A valid organisation selection is required. Return to your portal and sign in again.') }
        return
      }
      try {
        const [sessionResult, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        const token = sessionResult.data?.session?.access_token
        const user = userResult.data?.user
        if (!token || !user) throw new Error('Sign in required')
        const identityResponse = await fetch('/api/auth/session', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
        if (!identityResponse.ok) throw new Error('Your identity could not be verified.')
        const identity = await identityResponse.json() as { authenticated?: boolean; subject?: string }
        if (identity.authenticated !== true || identity.subject !== user.id) throw new Error('Your identity could not be verified.')
        const portal = isEmployeeRoute ? 'employee' : 'workspace'
        const accessResponse = await fetch(`/api/portal-access?portal=${portal}&organizationId=${encodeURIComponent(organizationId)}`, {
          headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
        })
        if (!accessResponse.ok) throw new Error('You do not have an active membership for this organisation.')
        const access = await accessResponse.json() as { memberships?: Membership[] }
        const matched = access.memberships?.find(item => item.organization_id === organizationId && item.dashboardPath === path)
        if (!matched) throw new Error('Your assigned role does not permit access to this dashboard.')
        if (matched.organization_status === 'suspended' || matched.organization_status === 'closed') throw new Error('This organisation workspace is not currently available.')
        if (matched.organization_status !== 'active' && matched.member_role !== 'owner') throw new Error('This organisation is not yet active. Contact its owner.')
        if (active) {
          setMembership(matched)
          setUserEmail(user.email || '')
          setStatus('allowed')
          setMessage(matched.organization_status === 'pending' ? 'Your organisation workspace is awaiting activation. Only owner onboarding access is available.' : 'Your membership and role have been verified.')
        }
      } catch (error) {
        if (active) { setStatus('denied'); setMessage(error instanceof Error ? error.message : 'Access could not be verified.') }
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

  return <main className="entry-page">
    <EntryHeader />
    <section className="single-panel-wrap">
      <section className="access-panel login-panel">
        <div className="access-panel-top"><div className="access-icon">{isEmployeeRoute ? <CircleUserRound size={22}/> : <BriefcaseBusiness size={22}/>}</div><span className="access-eyebrow">REGISTAFY SECURE WORKSPACE</span></div>
        {status === 'checking' ? <div className="auth-loading"><LoaderCircle size={20} className="spin"/> {message}</div> : status === 'denied' ? <>
          <h2>Access not authorised</h2>
          <p className="access-description">{message}</p>
          <button className="auth-submit" onClick={() => navigate(isEmployeeRoute ? '/employee' : '/workspace')}>Return to sign in</button>
        </> : <>
          <h2>{membership?.display_name}</h2>
          <p className="access-description">Signed in as {userEmail || 'your account'} · {membership?.member_role.replace('_',' ')}</p>
          <div className="access-divider"/>
          <div className="provisioning-state"><span className="access-state-indicator"/><div><b>{membership?.organization_status === 'pending' ? 'Workspace pending activation' : 'Role-authorised portal access'}</b><p>{message}</p></div></div>
          <div className="access-guidance"><ShieldCheck size={16}/><span>Access was checked against your current server-side organisation membership. Changing this URL cannot grant a different role.</span></div>
          <div className="membership-list"><b className="membership-heading">Your authorised role</b><div className="membership-item"><span><b>{membership?.member_role.replace('_',' ')}</b><small>{membership?.slug}</small></span><span className="membership-state">Verified</span></div></div>
          <p className="membership-empty">The role-protected portal shell is available. Workforce records, attendance and management actions remain disabled until their individual server APIs and permission tests are completed.</p>
          <button className="auth-submit auth-secondary" onClick={signOut} disabled={busy}><LogOut size={16}/> {busy ? 'Please wait…' : 'Sign out'}</button>
        </>}
        <div className="access-footer"><span><LockKeyhole size={13}/> Protected {isEmployeeRoute ? 'employee' : 'organisation'} route</span><span>REGISTAFY</span></div>
      </section>
    </section>
    <Footer/>
  </main>
}

export default function App() {
  const [locationKey, setLocationKey] = useState(() => window.location.pathname + window.location.hostname)
  useEffect(() => {
    const update = () => setLocationKey(window.location.pathname + window.location.hostname)
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  const page = useMemo(() => resolvePage(window.location.pathname, window.location.hostname), [locationKey])
  if (page === 'workspace-create') return <WorkspaceCreatePage />
  if (page === 'workspace-signup') return <WorkspaceSignUpPage />
  if (page === 'workspace-login') return <LoginPage portal="workspace" />
  if (page === 'employee-login') return <LoginPage portal="employee" />
  if (page === 'dashboard') return <DashboardPage />
  return <HomePage />
}
