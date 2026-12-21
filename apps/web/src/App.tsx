import { useState } from 'react'
import { Activity, ArrowUpRight, Bell, CalendarDays, Check, ChevronDown, CircleHelp, Clock3, Download, LayoutDashboard, MapPin, Menu, MoreHorizontal, Search, Settings2, ShieldCheck, Users, X } from 'lucide-react'

type View = 'Overview' | 'Attendance' | 'People' | 'Sites & shifts' | 'Reports' | 'Settings'
const nav = [
  { label: 'Overview' as View, icon: LayoutDashboard }, { label: 'Attendance' as View, icon: Clock3 },
  { label: 'People' as View, icon: Users }, { label: 'Sites & shifts' as View, icon: MapPin },
  { label: 'Reports' as View, icon: Activity }, { label: 'Settings' as View, icon: Settings2 },
]
const people = [
  { name: 'Amara Okafor', role: 'Operations', initials: 'AO', site: 'Victoria Island', status: 'On time', time: '08:42 AM' },
  { name: 'Tunde Bakare', role: 'Customer care', initials: 'TB', site: 'Ikeja', status: 'On time', time: '08:51 AM' },
  { name: 'Chisom Eze', role: 'Finance', initials: 'CE', site: 'Victoria Island', status: 'Late', time: '09:17 AM' },
  { name: 'Mariam Yusuf', role: 'People team', initials: 'MY', site: 'Remote', status: 'Remote', time: '08:36 AM' },
  { name: 'David Obi', role: 'Field operations', initials: 'DO', site: 'Ikeja', status: 'Review', time: '—' },
]
const metrics = [
  { label: 'Present today', value: '184', delta: '+8.2%', note: 'vs. last Tuesday', icon: Users },
  { label: 'On-time arrival', value: '92.4%', delta: '+2.1%', note: 'vs. last Tuesday', icon: Clock3 },
  { label: 'Needs attention', value: '07', delta: '3 open', note: 'exceptions to review', icon: ShieldCheck },
  { label: 'Hours recorded', value: '1,286', delta: '+4.6%', note: 'vs. last Tuesday', icon: Activity },
]
export default function App() {
 const [view,setView]=useState<View>('Overview')
 const [mobileOpen,setMobileOpen]=useState(false)
 const [query,setQuery]=useState('')
 const filtered=people.filter(p=>(p.name+p.role+p.site).toLowerCase().includes(query.toLowerCase()))
 return <div className="app-shell">
  <aside className={mobileOpen?'sidebar open':'sidebar'}>
   <div className="brand"><div className="brand-mark">r<span>.</span></div><div><strong>registafy</strong><small>WORKFORCE OS</small></div><button className="mobile-close" onClick={()=>setMobileOpen(false)} aria-label="Close menu"><X size={18}/></button></div>
   <div className="workspace-switch"><div className="workspace-avatar">N</div><div><b>Northstar Services</b><small>Business workspace</small></div><ChevronDown size={15}/></div>
   <div className="nav-caption">WORKSPACE</div>
   <nav>{nav.map(item=><button key={item.label} onClick={()=>{setView(item.label);setMobileOpen(false)}} className={view===item.label?'nav-item active':'nav-item'}><item.icon size={18}/><span>{item.label}</span>{item.label==='Attendance'&&<i>7</i>}</button>)}</nav>
   <div className="sidebar-bottom"><div className="help-card"><CircleHelp size={17}/><b>Need a hand?</b><p>Explore the quick-start guide to get your team set up.</p><button onClick={()=>setView('Settings')}>Open help centre ↗</button></div><div className="user-profile"><div className="avatar admin">IB</div><div><b>Ibukun A.</b><small>Workspace admin</small></div><MoreHorizontal size={18}/></div></div>
  </aside>
  {mobileOpen&&<button className="scrim" onClick={()=>setMobileOpen(false)} aria-label="Close navigation"/>}
  <main className="main-area">
   <header className="topbar"><button className="icon-button mobile-menu" onClick={()=>setMobileOpen(true)} aria-label="Open menu"><Menu/></button><div className="breadcrumbs">Workspace <span>/</span> <b>{view}</b></div><div className="top-actions"><div className="status-live"><span/> Preview environment</div><button className="icon-button" aria-label="Notifications"><Bell size={18}/></button><div className="avatar admin top-avatar">IB</div></div></header>
   <div className="content">
    <div className="page-heading"><div><div className="eyebrow">TUESDAY, 21 DECEMBER 2026 <span>•</span> LAGOS, NIGERIA</div><h1>{view==='Overview'?'Good morning, Ibukun':view}</h1><p>{view==='Overview'?'Here’s the rhythm of your workforce today.':`A clear view of ${view.toLowerCase()} across your workspace.`}</p></div><div className="heading-actions"><button className="button button-quiet"><CalendarDays size={16}/>Today<ChevronDown size={14}/></button><button className="button button-dark" onClick={()=>setView('People')}><Users size={16}/>Manage team</button></div></div>
    <div className="demo-banner"><span className="demo-dot"/> Preview workspace <span>Illustrative sample data — connect an organisation to see live records.</span></div>
    {view==='Overview'||view==='Attendance'?<>
     <section className="metric-grid">{metrics.map((m,i)=><article className="metric-card" key={m.label}><div className="metric-top"><span>{m.label}</span><m.icon size={17}/></div><div className="metric-value">{m.value}</div><div className="metric-foot"><span className={i===2?'neutral':'positive'}>{i===2?'•':'↗'} {m.delta}</span><span>{m.note}</span></div><div className={'metric-accent accent-'+i}/></article>)}</section>
     <section className="middle-grid"><article className="panel attendance-panel"><div className="panel-heading"><div><h2>Attendance pulse</h2><p>How your team is showing up today</p></div><button className="text-button" onClick={()=>setView('Attendance')}>View attendance ↗</button></div><div className="pulse-content"><div className="donut"><div><strong>184</strong><small>of 199 staff</small></div></div><div className="legend"><div><i className="dot present"/><span>Present</span><b>184 <small>92.4%</small></b></div><div><i className="dot late"/><span>Late</span><b>08 <small>4.0%</small></b></div><div><i className="dot absent"/><span>Absent</span><b>05 <small>2.5%</small></b></div><div><i className="dot review"/><span>On leave / review</span><b>02 <small>1.0%</small></b></div></div></div><div className="panel-note"><span><Activity size={15}/> Steady start</span> Arrival pace is 2.1% ahead of last Tuesday.</div></article>
      <article className="panel exception-panel"><div className="panel-heading"><div><h2>Needs your attention</h2><p>Exceptions waiting for a decision</p></div><span className="count-pill">07 open</span></div><div className="exception-list"><div className="exception-row"><div className="exception-icon amber"><Clock3 size={17}/></div><div><b>Missing clock-out</b><small>2 employees · yesterday</small></div><button onClick={()=>setView('Attendance')}>Review →</button></div><div className="exception-row"><div className="exception-icon blue"><MapPin size={17}/></div><div><b>Location needs review</b><small>3 check-ins · today</small></div><button onClick={()=>setView('Attendance')}>Review →</button></div><div className="exception-row"><div className="exception-icon rose"><ShieldCheck size={17}/></div><div><b>Identity verification</b><small>2 attempts · today</small></div><button onClick={()=>setView('Attendance')}>Review →</button></div></div><div className="exception-footer">Review decisions are recorded with an audit trail.</div></article></section>
     <section className="panel people-panel"><div className="panel-heading people-heading"><div><h2>Today’s attendance</h2><p>Latest employee check-ins across your sites</p></div><div className="table-actions"><div className="search-box"><Search size={15}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search people"/></div><button className="button button-quiet small"><Download size={15}/>Export</button></div></div><div className="table-wrap"><table><thead><tr><th>EMPLOYEE</th><th>WORK LOCATION</th><th>CHECK-IN</th><th>STATUS</th><th/></tr></thead><tbody>{filtered.map(p=><tr key={p.name}><td><div className="person-cell"><div className="avatar">{p.initials}</div><div><b>{p.name}</b><small>{p.role}</small></div></div></td><td>{p.site}</td><td className="time-cell">{p.time}</td><td><span className={'status status-'+p.status.toLowerCase().replace(' ','-')}>{p.status}</span></td><td><button className="row-more" aria-label={'More actions for '+p.name}><MoreHorizontal size={18}/></button></td></tr>)}</tbody></table>{filtered.length===0&&<div className="empty-state">No employees match “{query}”.</div>}</div><div className="table-footer">Showing {filtered.length} illustrative employees <button onClick={()=>setView('People')}>View all employees →</button></div></section>
    </>:<section className="panel coming-panel"><div className="coming-icon"><Check size={22}/></div><h2>{view} workspace</h2><p>This section is part of the product navigation. Live workflows will be added after the data model and access controls are in place.</p><div className="coming-note"><ShieldCheck size={17}/> No live employee or attendance data is connected yet.</div></section>}
    <footer className="page-footer"><span>REGISTAFY <i>•</i> WORKFORCE, IN RHYTHM</span><span>Secure by design. Built for teams that move.</span></footer>
   </div>
  </main>
 </div>
}