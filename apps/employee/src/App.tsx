import { ArrowRight, CircleUserRound, Fingerprint } from 'lucide-react'

const portalUrl = (import.meta.env.VITE_PORTAL_URL?.trim() || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '')

export default function App() {
  return (
    <div className="emp-shell">
      <header className="emp-header">
        <div className="emp-brand">
          <svg width="30" height="30" viewBox="0 0 512 512" aria-hidden="true">
            <rect width="512" height="512" rx="116" fill="#2563EB" />
            <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
            <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <b>Registafy</b>
        </div>
      </header>
      <main className="emp-main">
        <div className="emp-card">
          <div className="emp-icon"><CircleUserRound size={20} strokeWidth={1.6} /></div>
          <h1>Employee portal</h1>
          <p>Sign in to view your shift, verify with fingerprint or Face ID, and record attendance.</p>
          <a className="emp-btn" href={`${portalUrl}/employee`}>
            Open employee sign in <ArrowRight size={16} />
          </a>
          <div className="emp-note"><Fingerprint size={14} /><span>New workers join using the invite link from their organisation</span></div>
        </div>
      </main>
    </div>
  )
}
