import { ArrowRight, CircleUserRound, Fingerprint } from 'lucide-react'

const portalUrl = (import.meta.env.VITE_PORTAL_URL?.trim() || 'https://registafy.netlify.app').replace(/\/+$/, '')

export default function App() {
  return (
    <div className="emp-shell">
      <header className="emp-header">
        <div className="emp-brand"><span>r.</span><b>Registafy</b></div>
      </header>
      <main className="emp-main">
        <div className="emp-card">
          <div className="emp-icon"><CircleUserRound size={20} strokeWidth={1.6} /></div>
          <h1>Employee portal</h1>
          <p>Sign in to view your shift, verify with fingerprint or Face ID, and record attendance.</p>
          <a className="emp-btn" href={`${portalUrl}/employee`}>
            Open employee sign in <ArrowRight size={16} />
          </a>
          <a className="emp-btn emp-btn-secondary" href={`${portalUrl}/employee/sign-up`}>
            Create account
          </a>
          <div className="emp-note"><Fingerprint size={14} /><span>Uses your work email and device biometrics</span></div>
        </div>
      </main>
    </div>
  )
}
