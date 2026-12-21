import { LockKeyhole, ShieldCheck } from 'lucide-react'

export default function App() {
  return (
    <div className="employee-app employee-setup">
      <header className="employee-header">
        <div className="employee-brand"><span>r.</span><b>registafy</b></div>
        <div className="employee-signed-out"><LockKeyhole size={14} /> Signed out</div>
      </header>
      <main className="employee-main employee-setup-main">
        <div className="employee-setup-icon"><ShieldCheck size={25} /></div>
        <span className="eyebrow">EMPLOYEE ACCESS</span>
        <h1>No employee account connected</h1>
        <p>This device is not signed in to a REGISTAFY employee account. No employee profile, shift, location assignment or attendance history has been loaded.</p>
        <div className="employee-setup-note">Employee sign-in will be enabled after the shared authentication and organisation-membership services are configured.</div>
      </main>
      <footer className="employee-footer">REGISTAFY <span>•</span> YOUR WORKDAY, MADE CLEAR</footer>
    </div>
  )
}
