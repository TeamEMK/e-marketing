// Approvals → Salary Slip tab: pending salary-slip-download requests, decided
// by Simran Gurnani or an admin (was nothing before 2026-12-14 — the Download
// button on the Salary Calculator went straight to a PDF for anyone who could
// reach that page). loadSalarySlipApprovals fetches /api/salary/slip-requests
// and hands the rows over with salSlipSetReact; salSlipReview (the call and
// its toasts) stays in public/js/salary-approvals.js.
import { useEffect, useState } from 'react';
import { legacy, css } from '../lib/app.js';

const TH = 'padding:9px 14px;text-align:left;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase';
const TH_C = 'padding:9px 14px;text-align:center;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!m) return String(ym || '');
  return `${MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}`;
}

function ActionCell({ r, busy, review }) {
  if (busy) return (
    <span ref={css('display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#64748b;font-weight:600')}>
      <span ref={css('width:13px;height:13px;border:2px solid #e2e8f0;border-top-color:#4f46e5;border-radius:50%;display:inline-block;animation:spin .7s linear infinite')}></span>
      {busy === 'approved' ? 'Approving…' : 'Rejecting…'}
    </span>
  );
  return (
    <>
      <button onClick={() => review(r.id, 'approved')} ref={css('background:#16a34a;color:#fff;border:none;border-radius:6px;padding:6px 14px;font-size:12px;font-weight:600;cursor:pointer;margin-right:6px')}>✅ Approve</button>
      <button onClick={() => review(r.id, 'rejected')} ref={css('background:#dc2626;color:#fff;border:none;border-radius:6px;padding:6px 14px;font-size:12px;font-weight:600;cursor:pointer')}>❌ Reject</button>
    </>
  );
}

export default function SalarySlipApprovals() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState({});   // request id → 'approved' | 'rejected' while its call runs
  useEffect(() => {
    legacy('salSlipSetReact', d => { setData(d || { rows: [] }); setBusy({}); });
    return () => legacy('salSlipSetReact', null);
  }, []);
  if (!data) return null;
  if (data.error) return <div ref={css('padding:20px;color:#dc2626;font-size:13px')}>{data.error}</div>;
  const rows = data.rows || [];
  if (!rows.length) return <div ref={css('padding:24px;text-align:center;color:#94a3b8;font-size:13px')}>✅ No pending salary slip requests!</div>;
  const review = (id, action) => legacy('salSlipReview', id, action, () => setBusy(b => ({ ...b, [id]: action })));

  return (
    <table ref={css('width:100%;border-collapse:collapse')}>
      <thead><tr ref={css('background:#f8fafc;border-bottom:2px solid #e2e8f0')}>
        <th ref={css(TH)}>Employee</th>
        <th ref={css(TH)}>Month</th>
        <th ref={css(TH)}>Requested By</th>
        <th ref={css(TH)}>Requested On</th>
        <th ref={css(TH_C)}>Action</th>
      </tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={r.id} ref={css(i % 2 ? 'background:#f8fafc' : '')}>
            <td ref={css('padding:9px 14px;font-size:13px;font-weight:600')}>
              {r.employeeName}
              {r.employeeDepartment ? <><br /><span ref={css('color:#94a3b8;font-size:11px;font-weight:500')}>{r.employeeDepartment}</span></> : null}
            </td>
            <td ref={css('padding:9px 14px;font-size:12px')}>{monthLabel(r.month)}</td>
            <td ref={css('padding:9px 14px;font-size:13px;font-weight:600')}>{r.requestedByName}</td>
            <td ref={css('padding:9px 14px;font-size:12px;color:#64748b')}>{r.created_at ? new Date(r.created_at).toLocaleString('en-IN') : '—'}</td>
            <td ref={css('padding:9px 14px;text-align:center')}><ActionCell r={r} busy={busy[r.id]} review={review} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
