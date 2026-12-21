import { ArrowUpRight, Building2, CheckCircle2, LockKeyhole, ShieldCheck, Users, Workflow } from 'lucide-react'

const capabilities = [
  { icon: Users, title: 'People operations', detail: 'Bring teams, roles and workforce records into one organised workspace.' },
  { icon: Workflow, title: 'Attendance workflows', detail: 'Build a clearer view of time, shifts and operational activity.' },
  { icon: ShieldCheck, title: 'Accountable access', detail: 'Keep organisation access structured around roles and responsibilities.' },
]

export default function App() {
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
          <h2 id="access-title">Welcome to Registafy</h2>
          <p className="access-description">Your organisation's workspace will be available here when your account has been set up.</p>

          <div className="access-divider" />

          <div className="access-state">
            <span className="access-state-indicator" />
            <div>
              <b>Workspace access is being prepared</b>
              <p>Account registration and sign-in are not open yet. You don't need to do anything on this page for now.</p>
            </div>
          </div>

          <div className="access-guidance">
            <CheckCircle2 size={16} />
            <span>Once access opens, your organisation will provide the right sign-in details.</span>
          </div>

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
