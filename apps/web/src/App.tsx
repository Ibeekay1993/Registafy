import { FormEvent, useEffect, useState } from 'react'
import { Building2, CheckCircle2, LockKeyhole, ShieldCheck, Users, Workflow, LogOut, LoaderCircle } from 'lucide-react'
import { authClient, authConfigurationReady } from './auth-client'

type AuthSession = {
  user: { id: string; name?: string | null; email?: string | null }
}

const capabilities = [
  { icon: Users, title: 'People operations', detail: 'Bring teams, roles and workforce records into one organised workspace.' },
  { icon: Workflow, title: 'Attendance workflows', detail: 'Build a clearer view of time, shifts and operational activity.' },
  { icon: ShieldCheck, title: 'Accountable access', detail: 'Keep organisation access structured around roles and responsibilities.' },
]

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('')
  const [serverVerified, setServerVerified] = useState(false)

  const verifyServerIdentity = async (token: string, expectedSubject: string) => {
    if (!authClient || !token) return false
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'omit',
      cache: 'no-store',
    })
    if (!response.ok) return false
    const result: unknown = await response.json()
    return typeof result === 'object' && result !== null && 'authenticated' in result && result.authenticated === true && 'subject' in result && result.subject === expectedSubject
  }

  useEffect(() => {
    let active = true
    const loadSession = async () => {
      if (!authClient) {
        if (active) setLoading(false)
        return
      }
      try {
        const [result, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        if (active) {
          const nextSession = (userResult.data?.user ? { user: userResult.data.user } : null) as AuthSession | null
          setSession(nextSession)
          const token = result.data?.session?.access_token
          if (nextSession && token) setServerVerified(await verifyServerIdentity(token, nextSession.user.id))
        }
      } catch {
        if (active) setMessage('We could not check your sign-in session. Please try again.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadSession()
    return () => { active = false }
  }, [])

  const handleSignIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!authClient) return
    setSubmitting(true)
    setMessage('')
    try {
      const result = await authClient.signInWithPassword({ email: email.trim(), password })
      if (result.error) {
        setMessage(result.error.message || 'Sign-in was unsuccessful. Check your details and try again.')
      } else {
        const [current, userResult] = await Promise.all([authClient.getSession(), authClient.getUser()])
        const nextSession = (userResult.data?.user ? { user: userResult.data.user } : null) as AuthSession | null
        setSession(nextSession)
        const token = current.data?.session?.access_token
        setServerVerified(nextSession && token ? await verifyServerIdentity(token, nextSession.user.id) : false)
        setPassword('')
        setMessage('')
      }
    } catch {
      setMessage('We could not complete sign-in. Please try again.')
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
      setMessage('You have been signed out.')
    } catch {
      setMessage('Sign-out could not be completed. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="entry-page">
      <header className="entry-header">
        <a className="entry-brand" href="/" aria-label="Registafy home">
          <span className="entry-brand-mark">r<span>.</span></span>
          <span className="entry-brand-word">registafy<small>WORKFORCE MANAGEMENT</small></span>
        </a>
        <div className="entry-header-right">
          <span className="entry-secure-label"><LockKeyhole size={14} /> Secure workspace access</span>
        </div>
      </header>

      <section className="entry-layout">
        <div className="entry-story">
          <div className="entry-kicker"><span /> WORKFORCE, IN RHYTHM</div>
          <h1>Bring your people and operations <em>into sync.</em></h1>
          <p className="entry-intro">A considered workspace for managing teams, attendance and the everyday work that keeps your organisation moving.</p>
          <div className="entry-capabilities">
            {capabilities.map(({ icon: Icon, title, detail }) => (
              <div className="entry-capability" key={title}>
                <span className="entry-capability-icon"><Icon size={18} strokeWidth={1.8} /></span>
                <span><b>{title}</b><small>{detail}</small></span>
              </div>
            ))}
          </div>
          <div className="entry-trust-note">
            <ShieldCheck size={16} />
            <span>Designed for clear accountability across every team.</span>
          </div>
        </div>

        <section className="access-panel" aria-labelledby="access-title">
          <div className="access-panel-top">
            <div className="access-icon"><Building2 size={22} strokeWidth={1.7} /></div>
            <span className="access-eyebrow">YOUR WORKSPACE</span>
          </div>
          {loading ? (
            <div className="auth-loading"><LoaderCircle size={20} className="spin" /> Checking your secure session…</div>
          ) : session ? (
            <>
              <h2 id="access-title">You're signed in</h2>
              <p className="access-description">Signed in as {session.user.email || session.user.name || 'your account'}.</p>
              <div className="access-divider" />
              <div className="access-state">
                <span className="access-state-indicator" />
                <div>
                  <b>{serverVerified ? 'Server identity verified' : 'Server verification is not complete'}</b>
                  <p>{serverVerified ? 'Neon confirmed your identity token with the server. Organisation membership and role authorisation are separate checks and are not yet connected.' : 'Your Neon session is active, but the Netlify JWT verification step could not be completed. Organisation access remains unavailable until verification and membership checks are in place.'}</p>
                </div>
              </div>
              <button className="auth-submit auth-secondary" type="button" onClick={handleSignOut} disabled={submitting}>
                <LogOut size={16} /> {submitting ? 'Please wait…' : 'Sign out'}
              </button>
            </>
          ) : (
            <>
              <h2 id="access-title">Welcome back</h2>
              <p className="access-description">Sign in with the account provided by your organisation.</p>
              <div className="access-divider" />
              {!authConfigurationReady ? (
                <div className="auth-notice">Secure sign-in is not configured for this deployment yet. Please contact your REGISTAFY administrator.</div>
              ) : (
                <form className="auth-form" onSubmit={handleSignIn}>
                  <label htmlFor="email">Work email</label>
                  <input id="email" type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} placeholder="you@organisation.com" />
                  <label htmlFor="password">Password</label>
                  <input id="password" type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} placeholder="Enter your password" />
                  <button className="auth-submit" type="submit" disabled={submitting}>
                    {submitting ? <><LoaderCircle size={16} className="spin" /> Signing in…</> : 'Sign in securely'}
                  </button>
                </form>
              )}
              {message && <p className="auth-message" role="status">{message}</p>}
              <div className="access-guidance">
                <CheckCircle2 size={16} />
                <span>Access is limited to accounts with an authorised organisation membership. New account registration is not available here.</span>
              </div>
            </>
          )}
          <div className="access-footer">
            <span><LockKeyhole size={13} /> Private organisation access</span>
            <span>REGISTAFY</span>
          </div>
        </section>
      </section>

      <footer className="entry-footer">
        <span>© {new Date().getFullYear()} REGISTAFY</span>
        <span>Workforce, in rhythm.</span>
      </footer>
    </main>
  )
}
