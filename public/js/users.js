// ══════════════════════════════════════════════════════
// USERS
// ══════════════════════════════════════════════════════
let allUsersData = [];

// The actions row (search, 🏷 Departments, + Add User, CSV) is React (frontend/src/pages/
// UsersActions.jsx) when #usersTabActions carries data-react; its markup in app.html is the
// fallback. The search input keeps id="userSearch" and its own value (filterUsers reads it).
// View: { dept } — whether Departments shows (admin), null until loadUsers decides.
let USERS_ACT_REACT = null;
const _usersActView = { dept: null };
function usersActSetReact(fn) { USERS_ACT_REACT = fn; if (fn) fn({ ..._usersActView }); }
function _usersActReact(patch) {
  const root = document.getElementById('usersTabActions');
  if (!root || !root.dataset.react) return false;
  Object.assign(_usersActView, patch);
  if (USERS_ACT_REACT) USERS_ACT_REACT({ ..._usersActView });
  else if (!root._actMounted) { root._actMounted = true; emkReactMount('usersactions', root); }
  return true;
}

async function loadUsers() {
  if (typeof _usersTabsReact === 'function') _usersTabsReact({});   // mounts the sub-tabs (React, access.js)
  const deptBtn = document.getElementById('usersDeptBtn');
  if (!_usersActReact({ dept: !!(ME && ME.role === 'admin') }) && deptBtn) deptBtn.style.display = ME && ME.role === 'admin' ? '' : 'none';
  allUsersData = await api('/api/users');
  // Deactivate archives the row and deletes it, so the only trace of a
  // deactivated person is in Logs. Admins get them listed under the active
  // people instead, with an Activate button. Best-effort: a failure here must
  // not cost us the Users table.
  _usersGone = [];
  if (ME && ME.role === 'admin') {
    const gone = await api('/api/users/deactivated').catch(() => null);
    if (Array.isArray(gone)) _usersGone = gone;
  }
  _usersGoneShown = _usersGone;
  renderUsersTable(allUsersData);
}

// Bring a deactivated person back. This is the same restore the Logs page
// runs; the row goes back into `users` with its old id and everything on it.
// Tasks that moved to someone else at deactivation stay with them.
async function activateUser(archiveId, name) {
  const who = name || 'this user';
  if (!await appConfirm(`${who} will be able to sign in again and will show in every list. Tasks that were moved to someone else stay with them.`, `Activate ${who}?`)) return;
  const r = await api(`/api/deleted-records/${archiveId}/restore`, 'POST', {});
  if (!r || r.error) { appAlert((r && r.error) || 'Could not activate', 'Error'); return; }
  showToast(`✅ ${who} is active again`);
  loadUsers();
}

// ── Departments (admin): add one before anyone is in it ──
// The pop-up is React (frontend/src/pages/DeptManager.jsx, in #deptManagerRoot).
let DEPT_MGR_REACT = null, _deptMgrWanted = false;
function deptMgrSetReact(fn) { DEPT_MGR_REACT = fn; if (fn && _deptMgrWanted) { _deptMgrWanted = false; fn(); } }
function openDeptManager() {
  const root = document.getElementById('deptManagerRoot');
  if (!root || !ME || ME.role !== 'admin') return;
  if (DEPT_MGR_REACT) DEPT_MGR_REACT(); else { _deptMgrWanted = true; emkReactMount('deptmanager', root); }
}
// Add / remove: the new list, or the error to show. The pickers pick it up at once.
async function deptMgrSend(method, name) {
  const r = await api('/api/departments/extra', method, { name });
  if (r.error) return r.error;
  deptExtraSet(r.extra);
  showToast(method === 'POST' ? `🏷 "${name.trim()}" added` : `🗑 "${name}" removed`);
  return r;
}

// Search covers the deactivated rows too — someone looking for a name should
// find them whether or not the account is still active.
function filterUsers() {
  const q = (document.getElementById('userSearch')?.value||'').toLowerCase().trim();
  const match = u =>
    (u.name||'').toLowerCase().includes(q) ||
    (u.email||'').toLowerCase().includes(q) ||
    (u.department||'').toLowerCase().includes(q) ||
    (u.role||'').toLowerCase().includes(q) ||
    (u.phone||'').includes(q);
  _usersGoneShown = q ? _usersGone.filter(match) : _usersGone;
  renderUsersTable(q ? allUsersData.filter(match) : allUsersData);
}

function downloadUsersCSV() {
  const data = allUsersData;
  if (!data || !data.length) { alert('No user data to download.'); return; }
  const headers = ['Name','Email','Phone','Department','App Role','User Role'];
  const rows = data.map(u => [
    u.name || '',
    u.email || '',
    u.phone || '',
    u.department || '',
    u.role || '',
    u.user_role || ''
  ].map(v => '"' + String(v).replace(/"/g, '""') + '"'));
  const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'users.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// Map to store full user data for safe edit access (avoids inline special-char bugs)
const _usersMap = {};

// The table rows are a React page (frontend/src/pages/UsersRows.jsx), mounted
// into #usersTbody since 2026-10-30. Search, Add, CSV and the Edit form stay
// here; renderUsersTable() hands the filtered list to the React rows.
let USERS_REACT = null;   // fn({ users, gone }) from the React rows
let _usersShown = null;   // the list most recently handed over
let _usersGone = [];        // deactivated people, read back from the delete archive
let _usersGoneShown = [];   // the same list after the search box, like the active rows
const _usersView = () => ({ users: _usersShown || [], gone: _usersGoneShown });
function usersSetReact(fn) { USERS_REACT = fn; if (fn && _usersShown) fn(_usersView()); }

function renderUsersTable(users) {
  const tbody = document.getElementById('usersTbody');
  if (tbody && tbody.dataset.react) {
    _usersShown = users;
    users.forEach(u => { _usersMap[u.id] = u; });   // openEditUser(id) reads these
    if (USERS_REACT) return USERS_REACT(_usersView());
    return emkReactMount('users', tbody);
  }
}

// Extra Off — stored as JSON: [{day:6, weeks:[2,4]}]

// Page list shared by the user modal. Loaded once from /api/access/pages.
let _accessPages = null;
async function ensureAccessPages() {
  if (_accessPages) return _accessPages;
  const r = await api('/api/access/pages');
  _accessPages = Array.isArray(r) ? r : [];
  return _accessPages;
}
// Departments are not their own table — every list of them in this app
// (this picker, Client Master's handler-department filter, the Add Client
// handler dropdown) is derived the same way: distinct, non-empty
// users.department values, off whichever user list is already loaded.
// _usersMap already holds every user by the time this runs (populated at
// Users-page load), so no extra fetch is needed here. The pickers where a
// department is chosen (this one, a client's departments) also take the ones
// an admin added before anyone is in them (withExtraDepts; Users → Departments).
function uDeptList() {
  return withExtraDepts(Object.values(_usersMap).map(u => (u.department || '').trim()).filter(Boolean));
}

// The Add / Edit User form is React (frontend/src/pages/UserForm.jsx, in
// #userFormRoot) since 2026-10-31; #userModal and the functions below stay as
// the fallback. It gets the user (null on Add) and the department list.
let USER_FORM_REACT = null, _userFormWanted = null;
function userFormSetReact(fn) { USER_FORM_REACT = fn; if (fn && _userFormWanted) { const w = _userFormWanted; _userFormWanted = null; fn(w); } }
function _userFormReact(data) {
  const root = document.getElementById('userFormRoot');
  if (!root || !root.dataset.react) return false;
  if (USER_FORM_REACT) USER_FORM_REACT(data);
  else { _userFormWanted = data; emkReactMount('userform', root); }
  return true;
}

// Team Leader dropdown options for UserForm's "Reports to" field — anyone
// currently flagged is_team_leader, from the same directory already fetched
// for the list (never a second API call just for this).
function uTeamLeaderOptions(excludeId) {
  return (allUsersData || [])
    .filter(x => x.is_team_leader && Number(x.id) !== Number(excludeId))
    .map(x => ({ id: x.id, name: x.name }));
}

// Candidate pool + current picks for the "Team Members" multi-select shown
// when editing a Team Leader themselves — the user's own ask, 2026-12-15:
// assigning a team from the TL's own form, not by opening each member one at
// a time. Every non-client user except the TL themselves is a candidate;
// anyone whose tl_id already points here starts checked.
function uTeamMemberCandidates(excludeId) {
  return (allUsersData || [])
    .filter(x => x.role !== 'client' && Number(x.id) !== Number(excludeId))
    .map(x => ({ id: x.id, name: x.name, department: x.department || '' }));
}
function uCurrentTeamMemberIds(tlId) {
  return (allUsersData || []).filter(x => Number(x.tl_id) === Number(tlId)).map(x => x.id);
}

function openAddUser() {
  if (_userFormReact({ user: null, depts: uDeptList(), teamLeaders: uTeamLeaderOptions(), teamCandidates: [], currentTeamIds: [] })) return;
}

function openEditUser(id) {
  const u = _usersMap[id];
  if (!u) { appAlert('User data not found. Please refresh the page.'); return; }
  if (_userFormReact({
    user: u, depts: uDeptList(), teamLeaders: uTeamLeaderOptions(id),
    teamCandidates: uTeamMemberCandidates(id), currentTeamIds: uCurrentTeamMemberIds(id),
  })) return;
}

function downloadUserSample() {
  const csv = `name,email,password,role,user_role,phone,department\nJohn Doe,john@test.com,pass123,user,user,9876543210,Sales\nJane Smith,jane@test.com,pass123,hod,hod,9876543211,Production\nIT Admin,it@test.com,pass123,admin,user,9876543212,IT\nAdmin User,admin2@test.com,pass123,admin,admin,,Management`;
  const a = document.createElement('a');
  a.href = 'data:text/csv;charset=utf-8,'+encodeURIComponent(csv);
  a.download = 'users_sample.csv'; a.click();
  showToast('Sample CSV downloaded!');
}

// Reads the CSV and adds its users, for this form and the React one: the
// result line to show, or null when nothing went through (already toasted).
async function usersBulkUpload(file) {
  if (!file) { showToast('Please select a CSV file','error'); return null; }
  const text = await file.text();
  const lines = text.trim().split('\n');
  const hdrs = lines[0].toLowerCase().split(',').map(h=>h.trim());
  const users = [];
  for (let i=1; i<lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = lines[i].split(',').map(c=>c.trim());
    const u = {}; hdrs.forEach((h,hi) => u[h]=cols[hi]||'');
    if (u.name && u.email && u.password) users.push(u);
  }
  if (!users.length) { showToast('No valid rows found','error'); return null; }
  const r = await api('/api/users/bulk','POST',{users});
  if (r.error) { showToast(r.error,'error'); return null; }
  loadUsers();
  return `✅ Added: ${r.added}, Skipped: ${r.skipped}`;
}


// ══════════════════════════════════════════════════════
async function loadApprovalBadge() {
  const [d, lv, pr, rem, iss] = await Promise.all([
    api('/api/approvals/count'),
    api('/api/leaves/pending-count'),
    // Was ME.name === 'Naman Gupta'. The endpoint is approver-gated anyway, so
    // a mismatch here only ever meant a wasted 403 or a badge that never showed.
    ME.canApprovePayments ? api('/api/payment-requests?status=pending') : Promise.resolve([]),
    // Day-removal requests on approved leaves — they share the Leave tab.
    api('/api/leaves/day-removals'),
    invIsIssueApprover() ? api('/api/inventory/issues') : Promise.resolve([])
  ]);
  const taskCnt    = d.count  || 0;
  const leaveCnt   = (lv?.count || 0) + (Array.isArray(rem) ? rem.length : 0);
  const paymentCnt = Array.isArray(pr) ? pr.filter(r => r.bank_name !== '__system__' && r.status === 'pending').length : 0;
  const issueCnt   = Array.isArray(iss) ? iss.length : 0;
  const waCnt      = 0;
  const total = taskCnt + leaveCnt + paymentCnt + issueCnt;
  document.querySelectorAll('.nav-approval-badge').forEach(badge => {
    if (total > 0) {
      badge.textContent = total;
      badge.style.display = 'flex';
    } else {
      badge.style.display = 'none';
    }
  });
  // Approvals page tab badges
  setApprovalTabBadge('apprTaskBadge', taskCnt);
  setApprovalTabBadge('apprLeaveBadge', leaveCnt);
  setApprovalTabBadge('apprInvIssueBadge', issueCnt);
  setApprovalTabBadge('apprWaBadge', waCnt);
  document.querySelectorAll('.nav-wa-badge').forEach(waDelegBadge => {
    if (waCnt > 0) { waDelegBadge.textContent = waCnt; waDelegBadge.style.display = 'flex'; }
    else waDelegBadge.style.display = 'none';
  });
  // Also refresh transfer badge
  loadTransferBadge();
}

function switchApprovalTab(tab, el) {
  if (!_apprTabsReact({ active: tab })) {   // React tabs (core.js): the active one is in the view
    document.querySelectorAll('#page-approvals .tab').forEach(t=>t.classList.remove('active'));
    if (el) el.classList.add('active');
  }
  document.getElementById('approvalsPanel').style.display = tab==='task' ? 'block' : 'none';
  document.getElementById('transferApprovalsPanel').style.display = tab==='transfer' ? 'block' : 'none';
  const leavePanel = document.getElementById('leaveApprovalsPanel');
  if (leavePanel) leavePanel.style.display = tab==='leave' ? 'block' : 'none';
  const waPanel = document.getElementById('waDelPanel');
  if (waPanel) waPanel.style.display = tab==='wa' ? 'block' : 'none';
  const payPanel = document.getElementById('paymentApprovalsPanel');
  if (payPanel) payPanel.style.display = tab==='payment' ? 'block' : 'none';
  const mdoPanel = document.getElementById('mdoApprovalsPanel');
  if (mdoPanel) mdoPanel.style.display = tab==='mdo' ? 'block' : 'none';
  const salarySlipPanel = document.getElementById('salarySlipApprovalsPanel');
  if (salarySlipPanel) salarySlipPanel.style.display = tab==='salaryslip' ? 'block' : 'none';
  const invIssuePanel = document.getElementById('invIssueApprovalsPanel');
  if (invIssuePanel) invIssuePanel.style.display = tab==='invissue' ? 'block' : 'none';
  if (tab==='invissue') loadInvIssueApprovals();
  if (tab==='transfer') loadTransferApprovals();
  if (tab==='leave') loadLeaveApprovals();
  if (tab==='wa') loadWaDelegations();
  if (tab==='payment') loadPaymentApprovals();
  if (tab==='mdo') loadMdoApprovals();
  if (tab==='salaryslip') loadSalarySlipApprovals();
}

let APPR_REACT = null;   // fn(list) from the React list
let _apprList = null;
function apprSetReact(fn) { APPR_REACT = fn; if (fn && _apprList) fn(_apprList); }

async function loadApprovals() {
  // Transfer tab for everyone: admin/HOD/PC see their scope, others the
  // transfers coming to them.
  apprShowTab('transfer', 'apprTabTransfer');
  // WhatsApp Tasks tab — disabled (feature postponed)
  // if (ME.role === 'admin' || ME.name === 'Naman Gupta') {
  //   document.getElementById('apprTabWa').style.display = 'block';
  // }
  // Payment Approvals tab. The server decides — this used to hold its own copy
  // of the approver names, so a rename had to be made in two files or the tab
  // and the API disagreed about who was allowed in.
  if (ME.canApprovePayments) {
    apprShowTab('payment', 'apprTabPayment');
    loadPaymentApprovalsBadge();
  }
  // MDO Approvals tab — Purvi Saini only
  if (ME.canReviewMdoTasks) {
    apprShowTab('mdo', 'apprTabMdo');
  }
  // Salary Slip Approvals tab — Simran Gurnani or an admin only
  if (ME.canReviewSalarySlipRequests) {
    apprShowTab('salaryslip', 'apprTabSalarySlip');
    loadSalarySlipApprovals();
  }
  // Equipment Issues tab — whoever can approve a reported fault
  if (invIsIssueApprover()) {
    apprShowTab('invissue', 'apprTabInvIssue');
    loadInvIssueApprovals();
  }
  // Also pre-load leave approvals (so badge stays in sync)
  loadLeaveApprovals();

  const approvals = await api('/api/approvals');
  const container = document.getElementById('approvalsContent');
  setApprovalTabBadge('apprTaskBadge', approvals.length);
  // The task approvals list is a React page (frontend/src/pages/TaskApprovals.jsx)
  // since 2026-10-30, mounted into #approvalsContent; the tabs, badges and the
  // Approve / Reject calls stay here.
  if (container && container.dataset.react) {
    _apprList = Array.isArray(approvals) ? approvals : [];
    if (APPR_REACT) return APPR_REACT(_apprList);
    return emkReactMount('approvals', container);
  }

}

async function approveAllRevises() {
  if (!await appConfirm('Approve all pending revise requests? The proposed due dates will be applied.')) return;
  const r = await api('/api/approvals/approve-all-revises', 'POST', {});
  if (r.error) { showToast(r.error, 'error'); return; }
  showToast(`✅ ${r.approved||0} revise request approved`);
  loadApprovals();
  loadApprovalBadge();
}

async function handleApproval(id, action) {
  // The app's own pop-up, not the browser's prompt(). Cancel or Esc stops here;
  // with prompt() a cancel returned null and the request was rejected anyway.
  let note = '';
  if (action === 'rejected') {
    note = await appPromptText('Reason for rejection (optional):',
      { title: 'Reject request', placeholder: 'Reason for rejection...', okLabel: 'Reject', okClass: 'btn btn-danger' });
    if (typeof note !== 'string') return;
  }
  const r = await api(`/api/approvals/${id}`,'PUT',{action, note: note||''});
  // The server can refuse — e.g. a completion whose sub-tasks are still open.
  // Without this the toast claimed success while nothing had changed.
  if (r && r.error) { showToast(r.error, 'error'); return; }
  showToast(action === 'approved' ? '✅ Approved!' : '❌ Rejected!');
  loadApprovals();
  loadApprovalBadge();
}

// ── WhatsApp Delegation Functions ─────────────────────

async function loadWaDelegations() {
  const container = document.getElementById('waDelContent');
  if (!container) return;
  container.innerHTML = `<div class="empty">Loading…</div>`;
  const rows = await api('/api/wa-delegation');
  if (rows && rows.error) {
    container.innerHTML = `<div class="empty" style="padding:36px;color:#ef4444">❌ Server error: ${rows.error}<br><small style="color:#94a3b8">Please check Vercel logs for details.</small></div>`;
    return;
  }
  if (!Array.isArray(rows) || !rows.length) {
    loadApprovalBadge();
    container.innerHTML = `<div class="empty" style="padding:36px">✅ No pending WhatsApp tasks!</div>`;
    return;
  }
  container.innerHTML = `
    <div class="flat-tasks-table">
      <table>
        <thead><tr>
          <th>Task</th>
          <th>From (WhatsApp)</th>
          <th>Assign To</th>
          <th>Due Date</th>
          <th>Priority</th>
          <th>Remarks</th>
          <th>Received</th>
          <th style="min-width:140px">Action</th>
        </tr></thead>
        <tbody>
          ${rows.map(r => `
            <tr>
              <td style="max-width:220px;font-size:13px">${esc(r.description||'—')}</td>
              <td style="font-weight:600;font-size:13px">
                ${r.sender_name ? `${esc(r.sender_name)}<br>` : ''}
                <span style="color:#64748b;font-size:11px">${esc(r.sender_phone||'—')}</span>
              </td>
              <td style="font-size:13px">${esc(r.assignedToName||'—')}</td>
              <td style="font-size:12px;color:#64748b">${r.due_date ? fmtDate(r.due_date) : '—'}</td>
              <td><span class="status-badge ${r.priority||'low'}" style="font-size:10px;text-transform:capitalize">${r.priority||'low'}</span></td>
              <td style="font-size:12px;color:#64748b;max-width:150px">${esc(r.remarks||'—')}</td>
              <td style="font-size:11px;color:#94a3b8">${new Date(r.created_at).toLocaleString('en-IN',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'})}</td>
              <td>
                <button class="action-btn done" onclick="handleWaDelegation(${r.id},'approved')" style="margin-bottom:4px">✅ Approve</button>
                <button class="action-btn delete" onclick="handleWaDelegation(${r.id},'denied')">❌ Deny</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function handleWaDelegation(id, action) {
  const confirmed = await appConfirm(
    action === 'approved'
      ? 'Approve this task? It will be added to delegation_tasks and the sender will be notified (WhatsApp / email).'
      : 'Deny this task? The sender will be notified (WhatsApp / email).'
  );
  if (!confirmed) return;
  const r = await api(`/api/wa-delegation/${id}`, 'PUT', { action });
  if (r.error) { showToast(r.error, 'error'); return; }
  showToast(action === 'approved' ? '✅ Task approved and added to system!' : '❌ Task denied');
  loadWaDelegations();
  loadApprovalBadge();
}

// Deactivate (was Delete): shows the person's pending tasks, asks who takes them
// over, then POST /api/users/:id/deactivate. The tasks move with "from <name>" on
// them, the person can no longer sign in and leaves every list, their name stays
// on their old tasks, and an admin can bring them back from Logs.
async function deactivateUser(id) {
  const u = (allUsersData || []).find(x => Number(x.id) === Number(id));
  const name = (u && u.name) || 'this user';
  const counts = await api(`/api/users/${id}/open-tasks`);
  if (!counts || counts.error) { appAlert((counts && counts.error) || 'Could not read their tasks', 'Error'); return; }
  const open = (counts.delegation || 0) + (counts.checklist || 0);
  const others = (allUsersData || []).filter(x => Number(x.id) !== Number(id) && x.role !== 'client')
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  document.getElementById('deactOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'deactOverlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
  ov.innerHTML = `
    <div style="background:#fff;border-radius:14px;padding:20px 22px;width:460px;max-width:100%;box-shadow:0 20px 50px rgba(0,0,0,.25)">
      <h3 style="margin:0 0 10px;font-size:16px;font-weight:700;color:#0f172a">Deactivate ${dtEscape(name)}</h3>
      <div id="deactErr" style="display:none;background:#fee2e2;color:#b91c1c;border:1px solid #fecaca;border-radius:8px;padding:8px 10px;font-size:12px;margin-bottom:10px"></div>
      ${open ? `
        <p style="margin:0 0 8px;font-size:13px;color:#334155">${dtEscape(name)} has ${plural(counts.delegation, 'pending delegation task')} and ${plural(counts.checklist, 'pending checklist task')}. They move to:</p>
        <select id="deactTo" style="width:100%;padding:8px 10px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;font-family:inherit">
          <option value="">— Choose who takes over —</option>
          ${others.map(o => `<option value="${o.id}">${dtEscape(o.name)}${o.department ? ' · ' + dtEscape(o.department) : ''}</option>`).join('')}
        </select>
        <p style="margin:8px 0 0;font-size:12px;color:#64748b">Each moved task shows “from ${dtEscape(name)}”.</p>`
      : `<p style="margin:0;font-size:13px;color:#334155">${dtEscape(name)} has no pending tasks.</p>`}
      <p style="margin:12px 0 0;font-size:12px;color:#64748b">They can no longer sign in and leave every list. Their name stays on their old tasks, and an admin can bring them back from Logs.</p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button type="button" id="deactCancel" class="btn btn-outline">Cancel</button>
        <button type="button" id="deactGo" class="btn" style="background:#dc2626;color:#fff;border:none">Deactivate</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const fail = m => { const e = document.getElementById('deactErr'); e.textContent = m; e.style.display = 'block'; };
  ov.querySelector('#deactCancel').onclick = () => ov.remove();
  ov.querySelector('#deactGo').onclick = async () => {
    const to = open ? (document.getElementById('deactTo') || {}).value : '';
    if (open && !to) return fail('Choose who takes over the pending tasks');
    const btn = ov.querySelector('#deactGo');
    btn.disabled = true; btn.textContent = 'Deactivating…';
    const r = await api(`/api/users/${id}/deactivate`, 'POST', { transfer_to: to || null });
    if (!r || r.error) { btn.disabled = false; btn.textContent = 'Deactivate'; return fail((r && r.error) || 'Could not deactivate'); }
    ov.remove();
    const moved = (r.moved && (r.moved.delegation + r.moved.checklist)) || 0;
    showToast(moved ? `${name} deactivated — ${plural(moved, 'task')} moved to ${r.to}` : `${name} deactivated`);
    loadUsers();
  };
}
// Users → 🧹 Removed users' tasks (admin): pending tasks whose doer's account is
// gone ("— deleted user —" in the lists), grouped by that doer, with a tick each;
// Remove archives and deletes the ticked groups' tasks (Logs can bring them back).
async function openOrphanTasks() {
  const r = await api('/api/admin/orphan-tasks');
  if (!r || r.error) { appAlert((r && r.error) || 'Could not read the tasks', 'Error'); return; }
  const groups = r.groups || [];
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  document.getElementById('orphanOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'orphanOverlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
  const rows = groups.map((g, i) => `
    <label style="display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-bottom:1px solid #f1f5f9;cursor:pointer">
      <input type="checkbox" class="orphanPick" data-i="${i}" checked style="margin-top:3px;width:15px;height:15px;accent-color:#dc2626">
      <span style="flex:1;font-size:13px;color:#334155">
        <b>${g.name ? dtEscape(g.name) + ' (removed)' : 'Removed user #' + g.doer_id + ' · no record left'}</b><br>
        ${plural(g.delegation, 'pending delegation task')}, ${plural(g.checklist, 'pending checklist task')}
        ${g.given_by.length ? `<br><span style="color:#64748b">Given by ${g.given_by.map(dtEscape).join(', ')}</span>` : ''}
        ${g.what.length ? `<br><span style="color:#64748b;font-size:12px">${g.what.map(dtEscape).join(' · ')}</span>` : ''}
      </span>
    </label>`).join('');
  ov.innerHTML = `
    <div style="background:#fff;border-radius:14px;padding:20px 22px;width:520px;max-width:100%;max-height:85vh;overflow:auto;box-shadow:0 20px 50px rgba(0,0,0,.25)">
      <h3 style="margin:0 0 6px;font-size:16px;font-weight:700;color:#0f172a">Tasks of removed users</h3>
      <p style="margin:0 0 8px;font-size:12px;color:#64748b">Pending tasks whose doer's account no longer exists (shown as “— deleted user —”). Removed tasks go to Logs, where they can be restored.</p>
      <div id="orphanErr" style="display:none;background:#fee2e2;color:#b91c1c;border:1px solid #fecaca;border-radius:8px;padding:8px 10px;font-size:12px;margin-bottom:8px"></div>
      ${groups.length ? rows : '<p style="font-size:13px;color:#16a34a;margin:10px 0">Nothing to clear: every pending task has a doer.</p>'}
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">
        <button type="button" id="orphanClose" class="btn btn-outline">Close</button>
        ${groups.length ? '<button type="button" id="orphanGo" class="btn" style="background:#dc2626;color:#fff;border:none">Remove ticked tasks</button>' : ''}
      </div>
    </div>`;
  document.body.appendChild(ov);
  ov.querySelector('#orphanClose').onclick = () => ov.remove();
  const go = ov.querySelector('#orphanGo');
  if (!go) return;
  // Confirmed inside this pop-up: appConfirm's dialog (z-index 1000) would open
  // behind it (9999) and the click would seem to do nothing. First click asks,
  // the second removes; the pop-up says what it is doing and what it did.
  const err = ov.querySelector('#orphanErr');
  const closeBtn = ov.querySelector('#orphanClose');
  const status = document.createElement('div');
  status.style.cssText = 'display:none;margin-top:12px;padding:10px 12px;border-radius:8px;font-size:13px';
  go.parentElement.before(status);
  const say = (text, kind) => {
    status.textContent = text; status.style.display = 'block';
    status.style.background = kind === 'ok' ? '#dcfce7' : kind === 'warn' ? '#fef3c7' : '#eff6ff';
    status.style.color = kind === 'ok' ? '#15803d' : kind === 'warn' ? '#b45309' : '#1d4ed8';
  };
  const picked = () => [...ov.querySelectorAll('.orphanPick:checked')].map(cb => groups[Number(cb.dataset.i)]);
  const total = () => picked().reduce((n, g) => n + g.delegation + g.checklist, 0);
  let armed = false;
  ov.querySelectorAll('.orphanPick').forEach(cb => cb.addEventListener('change', () => {
    armed = false; go.textContent = 'Remove ticked tasks'; status.style.display = 'none';
  }));
  go.onclick = async () => {
    err.style.display = 'none';
    if (!picked().length) { err.textContent = 'Tick at least one'; err.style.display = 'block'; return; }
    const n = total();
    if (!armed) {
      armed = true;
      go.textContent = `Yes, remove ${plural(n, 'task')}`;
      say(`Remove ${plural(n, 'pending task')} of removed users? They go to Logs, where they can be restored. Click again to confirm.`, 'warn');
      return;
    }
    go.disabled = true; closeBtn.disabled = true;
    ov.querySelectorAll('.orphanPick').forEach(cb => { cb.disabled = true; });
    go.textContent = 'Removing…';
    say(`⏳ Removing ${plural(n, 'task')}… please wait, this can take a few seconds.`);
    const res = await api('/api/admin/orphan-tasks/remove', 'POST', { doer_ids: picked().map(g => g.doer_id) });
    closeBtn.disabled = false;
    if (!res || res.error) {
      armed = false; go.disabled = false; go.textContent = 'Remove ticked tasks';
      ov.querySelectorAll('.orphanPick').forEach(cb => { cb.disabled = false; });
      status.style.display = 'none';
      err.textContent = (res && res.error) || 'Could not remove'; err.style.display = 'block';
      return;
    }
    const done = res.removed.delegation + res.removed.checklist;
    say(`✅ ${plural(done, 'task')} removed. They are in Logs if you ever need them back.`, 'ok');
    go.style.display = 'none';
    showToast(`🗑 ${plural(done, 'task')} removed`);
    if (typeof loadAllTasks === 'function' && document.getElementById('page-alltasks')?.classList.contains('active')) loadAllTasks();
  };
}

// ══════════════════════════════════════════════════════
// PROFILE
// ══════════════════════════════════════════════════════
// The page is React (frontend/src/pages/Profile.jsx) since 2026-10-30: the
// details form, the password change and the Extra Working route switch live
// there. Changing or removing the photo is still handleProfileImage /
// removeProfileImage in core.js. Mounted once; it keeps what was typed, as
// the old form did, when the user leaves the page and comes back.
function loadProfilePage() {
  const root = document.getElementById('profileRoot');
  if (root && !PROFILE_REACT) emkReactMount('profile', root);
}

// Attendance (frontend/src/pages/Attendance.jsx) — phone punch in / punch out.
// Mounted once, like Profile; the page reloads its own data when it mounts.
let ATTENDANCE_REACT = false;
function loadAttendancePage() {
  const root = document.getElementById('attendanceRoot');
  if (!root || ATTENDANCE_REACT) return;
  // The flag is set from the result, not before the call: a mount that failed
  // (bundle did not load) must be retried the next time the page is opened,
  // not remembered as done.
  emkReactMount('attendance', root).then(ok => { ATTENDANCE_REACT = !!ok; });
}

// ══════════════════════════════════════════════════════
// 📆 MONDAY WEEKLY CHECK-IN
// ══════════════════════════════════════════════════════
let MW_DATA = null;
let MW_CHOSEN_SCORE = -10;
let MW_LAST_COMMITTED = null; // for live-preview comparison
// The pop-up is React (frontend/src/pages/MondayCheckin.jsx, in #mwRoot).
// It commits through mwCommitSend().
let MW_REACT = null, _mwWanted = null;
function mwSetReact(fn) { MW_REACT = fn; if (fn && _mwWanted) { const w = _mwWanted; _mwWanted = null; fn(w); } }

function mwScoreClass(score) {
  if (score === null || score === undefined) return '';
  if (score >= -10) return 'mw-good';
  if (score >= -40) return 'mw-warn';
  return 'mw-bad';
}
function mwFmtScore(score) {
  if (score === null || score === undefined) return '—';
  return (score > 0 ? '+' : '') + score.toFixed(1);
}
function mwFmtDateRange(start, end) {
  const fmt = d => {
    const [y,m,da] = d.split('-');
    return `${da} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][parseInt(m)-1]}`;
  };
  return `${fmt(start)} – ${fmt(end)}`;
}

// ── Rank / badge mapping based on score band ──
function mwRankFor(score) {
  if (score === null || score === undefined) return { icon: '⏳', title: 'No data' };
  if (score >= -5)  return { icon: '🏆', title: 'Legend'   };
  if (score >= -15) return { icon: '⭐', title: 'Achiever' };
  if (score >= -35) return { icon: '💪', title: 'Builder'  };
  if (score >= -60) return { icon: '📈', title: 'Climber'  };
  return                    { icon: '🔥', title: 'Hustler'  };
}

// Confetti — 30 emoji particles, 1.6s.
function mwConfetti() {
  const wrap = document.createElement('div');
  wrap.className = 'mw-confetti';
  const emojis = ['🎉','🎊','✨','⭐','🏆'];
  for (let i = 0; i < 30; i++) {
    const s = document.createElement('span');
    s.textContent = emojis[Math.floor(Math.random() * emojis.length)];
    s.style.left = (Math.random() * 100) + '%';
    s.style.top  = (-20 - Math.random() * 60) + 'px';
    s.style.animationDelay = (Math.random() * 0.3) + 's';
    s.style.setProperty('--dx', ((Math.random() - 0.5) * 200) + 'px');
    wrap.appendChild(s);
  }
  document.body.appendChild(wrap);
  setTimeout(() => wrap.remove(), 2200);
}

async function mwMaybeOpen() {
  try {
    const r = await api('/api/my-week-status');
    if (r && r.needsCheckin) {
      await mwLoadAndShow();
    }
  } catch(e) { /* silent — not critical */ }
}

async function mwLoadAndShow() {
  try {
    MW_DATA = await api('/api/my-week-data');
    if (!MW_DATA || MW_DATA.error) {
      showToast('Could not load weekly data', 'error');
      return;
    }

    // Header
    const hr = new Date(Date.now() + (5.5*60*60*1000)).getUTCHours();
    const greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
    const firstName = (ME.name || '').split(' ')[0] || '';
    const mwRoot = document.getElementById('mwRoot');
    if (mwRoot && mwRoot.dataset.react) {
      const lw0 = MW_DATA.lastWeek, last0 = lw0.stats.overall.score;
      MW_LAST_COMMITTED = lw0.plan && lw0.plan.user_committed_score !== null ? parseFloat(lw0.plan.user_committed_score) : null;
      // Same default as below: last week's score, rounded and kept within -100..0.
      const defaultScore = last0 !== null && last0 !== undefined ? Math.max(-100, Math.min(0, Math.round(last0))) : -10;
      MW_CHOSEN_SCORE = defaultScore;
      const view = { data: MW_DATA, greeting: `${greet}, ${firstName}`, subtitle: 'Monday Check-in · 30 seconds', defaultScore };
      if (MW_REACT) MW_REACT(view); else { _mwWanted = view; emkReactMount('mondaycheckin', mwRoot); }
      return;
    }
  } catch (e) {
    console.error('mwLoadAndShow:', e);
    showToast('Failed to open check-in', 'error');
  }
}

// Last week's delegation, checklist and FMS tasks, for the React pop-up's "▼ details".
async function mwFetchDetails() {
  const q = `start=${MW_DATA.lastWeek.start}&end=${MW_DATA.lastWeek.end}`;
  const [delRes, chlRes, fmsRes] = await Promise.all([
    api(`/api/my-week-tasks?type=delegation&${q}`),
    api(`/api/my-week-tasks?type=checklist&${q}`),
    api(`/api/my-week-fms-tasks?${q}`)
  ]);
  return { del: delRes.tasks || [], chl: chlRes.tasks || [], fms: fmsRes.tasks || [], today: MW_DATA.todayStr };
}

// The commit, for this pop-up and the React one: true once it went through (pop-up closed,
// confetti when earned, toast), otherwise the message to show.
async function mwCommitSend(score) {
  MW_CHOSEN_SCORE = score;
  try {
    const r = await api('/api/my-week-plan', 'POST', {
      startDate: MW_DATA.thisWeek.start,
      committedScore: MW_CHOSEN_SCORE
    });
    if (r.error) return r.error;
    if (MW_REACT) MW_REACT(null);
    const rank = mwRankFor(MW_CHOSEN_SCORE);
    // Confetti when user hit last week's target OR commits to top-tier this week.
    const lastActual = MW_DATA && MW_DATA.lastWeek ? MW_DATA.lastWeek.stats.overall.score : null;
    const lastCommit = MW_LAST_COMMITTED;
    const hitLast = lastCommit !== null && lastActual !== null && lastActual >= lastCommit;
    if (hitLast || MW_CHOSEN_SCORE >= -10) mwConfetti();
    showToast(`${rank.icon} Locked: ${mwFmtScore(MW_CHOSEN_SCORE)} — go be a ${rank.title} this week!`);
    return true;
  } catch (e) {
    return 'Network error: ' + e.message;
  }
}
