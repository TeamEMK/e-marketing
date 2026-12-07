// Dashboard → the action buttons, drawn into #dashBtns (was the markup loadDashboard
// in public/js/dashboard.js wrote there, plus the Manpur button core.js
// renderManpurTasksBtn puts in front of it).
// dashboard.js hands over which ones show through dashBtnsSetReact
//   { checklist, delegate, manpur: url | null }
// Order: Manpur Tasks, Checklist, Delegate.
//
// AI Dashboard, BA Credentials and Holidays were here until 2026-12-07. They
// are sidebar entries now — #nav-ai-dashboard, #nav-ba-creds and #nav-holidays
// in public/app.html — so they can be reached from any page rather than only
// this one. Each kept its own access test exactly: everyone, then
// ME.canSeeEmkCredentials, then ME.role === 'admin', all now in core.js beside
// the other nav rules. Transfer went the same day for a different reason: All
// Tasks already has its own 🔀 Transfer button (TasksButtons.jsx) opening the
// same modal, so the dashboard copy was a duplicate, not a move.
// amber-ui.js still moves #dashBtns into the top bar and shows / hides it.
import { useEffect, useState } from 'react';
import { legacy, css } from '../lib/app.js';

export default function DashBtns() {
  const [v, setV] = useState(null);
  useEffect(() => {
    legacy('dashBtnsSetReact', setV);
    return () => legacy('dashBtnsSetReact', null);
  }, []);
  if (!v) return null;
  return <>
    {v.manpur
      ? <button key="manpur" id="manpurTasksBtn" className="btn" ref={css('background:#0ea5e9;color:#fff')}
          title="Opens the Manpur Patrol Pump task manager in a new tab"
          onClick={() => window.open(v.manpur, '_blank', 'noopener')}>⛽ Manpur Tasks</button>
      : null}
    {v.checklist ? <button key="checklist" className="btn btn-green dash-btn-quiet" onClick={() => legacy('openChecklist')}>+ Checklist</button> : null}
    {v.delegate ? <button key="delegate" className="btn btn-primary" onClick={() => legacy('openDelegate')}>+ Delegate</button> : null}
  </>;
}
