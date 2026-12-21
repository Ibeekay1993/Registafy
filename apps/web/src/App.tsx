import { Building2, LockKeyhole, ShieldCheck } from 'lucide-react'

export default function App() {
  return (
    <div className="app-shell setup-shell">
      <aside className="sidebar setup-sidebar">
        <div className="brand">
          <div className="brand-mark">r<span>.</span></div>
          <div><strong>registafy</strong><small>WORKFORCE OS</small></div>
        </div>
        <div className="setup-sidebar-note">
          <ShieldCheck size={18} />
          <span>Secure workspace access</span>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar setup-topbar">
          <div className="breadcrumbs">REGISTAFY <span>/</span> <b>Workspace access</b></div>
          <div className="signed-out-label"><LockKeyhole size={14} /> Signed out</div>
        </header>
        <div className="content setup-content">
          <section className="setup-card">
            <div className="setup-icon"><Building2 size={25} /></div>
            <div className="eyebrow">WORKSPACE SETUP</div>
            <h1>No organisation connected</h1>
            <p className="setup-lead">You are not signed in, and no REGISTAFY account or organisation has been created from this browser.</p>
            <div className="setup-divider" />
            <div className="setup-status-row">
              <span className="setup-status-dot success" />
              <div><b>Database connection verified</b><small>REGISTAFY can reach its dedicated Neon database.</small></div>
            </div>
            <div className="setup-status-row">
              <span className="setup-status-dot pending" />
              <div><b>Authentication and workspace provisioning</b><small>Being configured. Account creation is not available yet.</small></div>
            </div>
            <div className="setup-notice">Live employee records, attendance figures and organisation details will appear only after an authenticated organisation is created. No sample records are being shown.</div>
          </section>
          <footer className="page-footer"><span>REGISTAFY <i>•</i> WORKFORCE, IN RHYTHM</span><span>Secure by design. Built for teams that move.</span></footer>
        </div>
      </main>
    </div>
  )
}
