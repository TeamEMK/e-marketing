// ══════════════════════════════════════════════════════
// 💰 SALARY SLIP APPROVALS — Simran Gurnani (or an admin) decides who may
// download a given employee's salary slip for a given month. See salary.js
// for the Request button this feeds, and backend/routes/salary-slip-requests.js
// for the server side.
// ══════════════════════════════════════════════════════
async function loadSalarySlipApprovals() {
  const el = document.getElementById('salarySlipApprovalsContent');
  if (!(el && el.dataset.react)) return;
  let data;
  try {
    const rows = await api('/api/salary/slip-requests');
    data = Array.isArray(rows) ? { rows } : { error: rows.error || 'Error loading requests' };
  } catch (e) { data = { error: 'Error: ' + e.message }; }
  _salSlipData = data;
  setApprovalTabBadge('apprSalarySlipBadge', Array.isArray(data.rows) ? data.rows.length : 0);
  if (SAL_SLIP_REACT) return SAL_SLIP_REACT(data);
  return emkReactMount('salaryslipapprovals', el);
}
let SAL_SLIP_REACT = null;   // fn({ rows } | { error }) from the React list
let _salSlipData = null;
function salSlipSetReact(fn) { SAL_SLIP_REACT = fn; if (fn && _salSlipData) fn(_salSlipData); }

// The React list passes onBusy and draws its own spinner.
async function salSlipReview(id, action, onBusy) {
  if (onBusy) onBusy();
  try {
    const r = await api(`/api/salary/slip-requests/${id}`, 'PUT', { action });
    if (r && r.error) { showToast(r.error, 'error'); loadSalarySlipApprovals(); return; }
    showToast(action === 'approved' ? '✅ Salary slip request approved' : '❌ Salary slip request rejected');
    loadSalarySlipApprovals();
  } catch (e) {
    showToast('Error: ' + e.message, 'error');
    loadSalarySlipApprovals();
  }
}
