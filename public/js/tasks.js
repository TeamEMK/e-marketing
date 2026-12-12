// ══════════════════════════════════════════════════════
// ALL TASKS
// ══════════════════════════════════════════════════════
let allTasksData = [];
let taskStatusFilter = 'pending';

let allTasksPage = 1;
// Bumped on every loadAllTasks() call. Whichever load owns the current value is
// the only one allowed to write allTasksData — see the guards after each await.
let _allTasksSeq = 0;
const ALL_TASKS_PAGE_SIZE = 50;

async function loadAllTasks() {
  // A dozen things call this — tab clicks, both date inputs, the doer filter,
  // Done, Revise, Reopen, delete, page open. Two of them overlapping used to
  // mean the response that arrived LAST won, even when it belonged to the
  // request made FIRST, so the table could settle on a stale or partial list.
  // Refreshing fixed it because a reload fires exactly one request. Claim a
  // ticket here and drop our own result after each await if someone newer holds it.
  const seq = ++_allTasksSeq;
  const isAdmin = ME.role==='admin';
  const isHod = ME.role==='hod';
  const isPC = ME.role==='pc';
  const isUser = ME.role==='user';
  const isDesktop = window.innerWidth >= 768;

  // Show/hide assign task button; label follows the active tab so the user knows
  // which form will open.
  const assignBtn = document.getElementById('tasksAssignBtn');
  if (_tasksBtnsOn()) {
    // React (TasksButtons.jsx) gets the same decision as the block below.
    _tasksBtnsReact({ assign: tasksType !== 'fms' && canDo(tasksType === 'checklist' ? 'create_checklist' : 'create_task'),
                      assignLabel: tasksType === 'checklist' ? '+ Checklist' : '+ Delegate Task' });
  } else if (assignBtn) {
    // Gated on the same permission POST /api/tasks asks for, not on the role.
    // The role check that used to be here is what let someone whose Daily Task
    // level had been dropped to View still open the Delegate form and only
    // learn on Assign that the server refuses. The dashboard's own + Delegate /
    // + Checklist buttons have always asked canDo(); this is the page that
    // drifted. Two consequences worth naming:
    //   • the key now follows the tab — the Checklist tab's button opens
    //     openChecklist(), which the route gates on create_checklist.
    //   • PC gains the button. `pc` was missing from the old role list even
    //     though its defaults carry create_task and the dashboard already shows
    //     it the button, so this closes that gap rather than widening access.
    // Still hidden for FMS (no in-app create — FMS rows come from Google Sheets).
    const canAssign = tasksType !== 'fms'
      && canDo(tasksType === 'checklist' ? 'create_checklist' : 'create_task');
    assignBtn.style.display = canAssign ? '' : 'none';
    // 'delegatebyme' and 'clienttasks' both open the Delegate form, same label.
    assignBtn.textContent = tasksType === 'checklist' ? '+ Checklist' : '+ Delegate Task';
  }

  // Delegate by Me tab — show only for users who can assign tasks
  // Client Tasks tab — a manager-only view of every task delegated TO a client.
  // Awaiting Date tab — open work carrying no deadline at all. Admin sees every
  // department, a hod only their own (the route enforces both); PC and plain
  // users do not get it, so the tab stays hidden for them.
  // React (frontend/src/pages/TasksTabs.jsx) takes the three as flags.
  if (!_tasksTabsReact({ dbm: !!(isAdmin || isHod || isUser), clients: !!(isAdmin || isHod || isPC),
                         awaiting: !!(isAdmin || isHod || canDo('admin_tasks')) })) {
    const dbmTab = document.getElementById('tasksTabDelByMe');
    if (dbmTab) dbmTab.style.display = (isAdmin || isHod || isUser) ? '' : 'none';
    const clientsTab = document.getElementById('tasksTabClients');
    if (clientsTab) clientsTab.style.display = (isAdmin || isHod || isPC) ? '' : 'none';
    const awaitingTab = document.getElementById('tasksTabAwaiting');
    if (awaitingTab) awaitingTab.style.display = (isAdmin || isHod || canDo('admin_tasks')) ? '' : 'none';
  }

  // Show doer filter + date range to everyone on desktop (employee dropdown
  // stays "All Employees" for non-admin/PC since backend scopes to own tasks).
  const filtersDiv = document.getElementById('tasksUserDateFilters');
  if (filtersDiv) {
    filtersDiv.style.display = isDesktop ? 'flex' : 'none';
  }
  _tasksUserReact({});   // mounts the filter row (React) on the first load
  _taskSearchMount();     // and the search box

  // Awaiting Date tab — its own shape (department > doer > tasks) and its own
  // fixed scope, so it returns before the shared table path runs. The status
  // tabs and the search/date filters are hidden while it is open: this list is
  // already "open work with no date", and those controls would offer filters
  // that either mean nothing here or quietly contradict it.
  const statusRow = document.getElementById('tasksStatusTabRow');
  if (tasksType === 'awaitingdate') {
    if (statusRow) statusRow.style.display = 'none';
    if (filtersDiv) filtersDiv.style.display = 'none';
    if (!_tasksBtnsReact({ assign: false }) && assignBtn) assignBtn.style.display = 'none';
    const data = await api('/api/tasks/awaiting-date');
    if (seq !== _allTasksSeq) return;
    renderAwaitingDate(data);
    return;
  }
  if (statusRow) statusRow.style.display = '';
  _tasksStatusReact();   // mounts the status tabs (React) on the first load

  // FMS Tasks tab — fetch from the FMS dashboard endpoint and normalize into the same shape
  if (tasksType === 'fms') {
    const empVal = document.getElementById('tasksUserFilter')?.value || 'all';
    const url = '/api/fms-dashboard' + (empVal !== 'all' ? `?employee=${empVal}` : '');
    const fmsData = await api(url);
    if (seq !== _allTasksSeq) return;
    const rows = (fmsData?.rows) || [];
    allTasksData = rows.map(r => ({
      id: r.stepId || r.id || 0,
      type: 'fms',
      // Keep FMS-specific fields so _buildFmsRowHtml can render them directly.
      fmsId: r.fmsId,
      stepId: r.stepId,
      rowNumber: r.rowNumber,
      fmsName: r.fmsName || '',
      stepName: r.stepName || '',
      doer: r.doer || '—',
      planValue: r.planValue || '',
      planTime: r.planTime || '',
      details: Array.isArray(r.details) ? r.details : [],
      isLate: !!r.isLate,
      // Aliased shape so existing filters / grouping keep working.
      description: `${r.fmsName || ''} — ${r.stepName || ''}`,
      assigned_to: null,
      assigned_by: null,
      assignedToName: r.doer || '—',
      assignedByName: r.doer || '—',
      due_date: r.planDate || '',
      status: 'pending',
      remarks: ''
    }));
    allTasksPage = 1;
    renderTasksTable();
    return;
  }

  const fetchType = (tasksType === 'delegatebyme' || tasksType === 'clienttasks') ? 'delegation' : tasksType;
  const mineParam = tasksType === 'delegatebyme' ? '&mine=1'
                  : tasksType === 'clienttasks' ? '&clients=1' : '';
  const dateFromVal = document.getElementById('tasksDateFrom')?.value || '';
  const dateToVal   = document.getElementById('tasksDateTo')?.value   || '';
  const rangeParam = (dateFromVal || dateToVal)
    ? `${dateFromVal ? `&from=${dateFromVal}` : ''}${dateToVal ? `&to=${dateToVal}` : ''}`
    : '';
  // "Delegate by Me" means everything I handed to someone else, and that has to
  // include recurring checklists: their own author could not see them anywhere
  // in the app, so a daily series set for a colleague could only be stopped by
  // an admin. /api/tasks answers for one table at a time, so this is two calls
  // merged; every row already carries its own `type`, which the Action buttons
  // read. Checklists are still capped at today + 30 days by the server, so a
  // long-running series does not bury the delegations.
  let data;
  if (tasksType === 'delegatebyme') {
    const [del, chk] = await Promise.all([
      api(`/api/tasks?type=delegation&mine=1${rangeParam}`),
      api(`/api/tasks?type=checklist&mine=1${rangeParam}`),
    ]);
    const flat = r => (r && r.grouped) ? r.grouped.reduce((a, g) => a.concat(g.tasks || []), []) : ((r && r.tasks) || []);
    data = { tasks: flat(del).concat(flat(chk)) };
  } else {
    data = await api(`/api/tasks?type=${fetchType}${mineParam}${rangeParam}`);
  }
  if (seq !== _allTasksSeq) return;

  // Flatten all tasks — admin, HOD and PC get grouped response
  let allTasks = [];
  if (tasksType === 'delegatebyme') {
    if (data.grouped) {
      data.grouped.forEach(g => g.tasks.forEach(t => allTasks.push(t)));
    } else {
      allTasks = data.tasks || [];
    }
    allTasks = allTasks.filter(t => String(t.assigned_by) === String(ME.id));
  } else if (isAdmin || isHod || ME.role==='pc' || canDo('admin_tasks')) {
    (data.grouped||[]).forEach(g => {
      g.tasks.forEach(t => allTasks.push(t));
    });
  } else {
    allTasks = data.tasks || [];
  }
  allTasksData = allTasks;
  allTasksPage = 1;

  // Admin / PC desktop: populate doer dropdown — skip for FMS (rows lack user IDs;
  // keeping the dropdown from delegation/checklist load so the user can still filter server-side).
  if ((isAdmin || isPC || canDo('admin_tasks')) && isDesktop && tasksType !== 'fms') {
    const userSel = document.getElementById('tasksUserFilter');
    if (_tasksUserOn()) {
      // Same list as below, handed to React (TasksFilters.jsx) as { opts, value }.
      const uniqueUsers = {};
      allTasks.forEach(t => {
        const id = t.assignedToId || t.assigned_to;
        if (id && t.assignedToName) uniqueUsers[id] = t.assignedToName;
      });
      const gone = n => /deleted user|\(removed\)$/.test(n);
      const opts = [{ value: 'all', label: 'All Employees' }].concat(Object.entries(uniqueUsers)
        .sort((a,b)=>(gone(a[1]) - gone(b[1])) || a[1].localeCompare(b[1])).map(([id, name]) => ({ value: String(id), label: name })));
      const prevVal = _tasksUserView.value;
      _tasksUserReact({ opts, value: prevVal && opts.some(o => o.value === prevVal) ? prevVal : 'all' });
    } else if (userSel) {
      const prevVal = userSel.value;
      const uniqueUsers = {};
      allTasks.forEach(t => {
        const id = t.assignedToId || t.assigned_to;
        if (id && t.assignedToName) uniqueUsers[id] = t.assignedToName;
      });
      userSel.innerHTML = '<option value="all">All Employees</option>';
      // Deleted doers go last, as their groups do below; '—' would sort them first.
      const gone = n => /deleted user|\(removed\)$/.test(n);
      Object.entries(uniqueUsers).sort((a,b)=>(gone(a[1]) - gone(b[1])) || a[1].localeCompare(b[1])).forEach(([id,name]) => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = name;
        userSel.appendChild(opt);
      });
      if (prevVal && [...userSel.options].some(o => o.value === prevVal)) userSel.value = prevVal;
    }
  }

  // Latest due date first, for everyone.
  //
  // This sort used to run for admin / PC only, so they saw the newest work at
  // the top while everybody else got the server's ORDER BY due_date ASC --
  // page one of three opened on the oldest rows and the recent ones were two
  // pages away. The server's order is left alone on purpose: core.js and
  // daily.js read the same endpoint and ascending is what they want.
  //
  // Admin / PC keep their extra rule, their own tasks ahead of everyone
  // else's, which is only meaningful on a list that holds other people's rows.
  const myId = String(ME.id);
  const floatsOwnTasks = isAdmin || isPC || canDo('admin_tasks');
  allTasks.sort((a, b) => {
    if (floatsOwnTasks) {
      const aMine = String(a.assigned_to) === myId ? 0 : 1;
      const bMine = String(b.assigned_to) === myId ? 0 : 1;
      if (aMine !== bMine) return aMine - bMine;
    }
    return (b.due_date || '').localeCompare(a.due_date || '');
  });
  allTasksData = allTasks;

  renderTasksTable();
}

// The employee + date filter row is React (frontend/src/pages/TasksFilters.jsx) when
// #tasksUserDateFilters carries data-react; its markup in app.html is the fallback.
// React keeps a hidden <select id="tasksUserFilter"> in step with the view (this file and
// tasks-report.js read its value and option text) and the date inputs keep their ids.
// View: { opts: [{ value, label }], value }.
let TASKS_USER_REACT = null;
const _tasksUserView = { opts: [{ value: 'all', label: 'All Employees' }], value: 'all' };
function tasksUserView() { return { ..._tasksUserView }; }
function tasksUserSetReact(fn) { TASKS_USER_REACT = fn; }
function _tasksUserOn() { const r = document.getElementById('tasksUserDateFilters'); return !!(r && r.dataset.react); }
function _tasksUserReact(patch) {
  const root = document.getElementById('tasksUserDateFilters');
  if (!root || !root.dataset.react) return false;
  Object.assign(_tasksUserView, patch);
  if (TASKS_USER_REACT) TASKS_USER_REACT({ ..._tasksUserView });
  else if (!root._filtersMounted) { root._filtersMounted = true; emkReactMount('tasksfilters', root); }
  return true;
}
// React's employee box: the pick lands in the hidden select (flushSync) before filterTasks reads it.
function tasksUserPick(v) { _tasksUserReact({ value: String(v) }); filterTasks(); }

// The buttons (Transfer / + Assign / Bulk Delete / PDF) are React (frontend/src/pages/
// TasksButtons.jsx) when #tasksBtnsRoot carries data-react; the buttons inside it in
// app.html are the fallback. View: { assign, assignLabel, bulk, pdf } — each null until
// its owner decides: loadAllTasks (assign), core.js init (bulk), atReportRender (pdf).
let TASKS_BTNS_REACT = null;
const _tasksBtnsView = { assign: null, assignLabel: null, bulk: null, pdf: null };
function tasksBtnsSetReact(fn) { TASKS_BTNS_REACT = fn; if (fn) fn({ ..._tasksBtnsView }); }
function _tasksBtnsOn() { const r = document.getElementById('tasksBtnsRoot'); return !!(r && r.dataset.react); }
function _tasksBtnsReact(patch) {
  const root = document.getElementById('tasksBtnsRoot');
  if (!root || !root.dataset.react) return false;
  Object.assign(_tasksBtnsView, patch);
  if (TASKS_BTNS_REACT) TASKS_BTNS_REACT({ ..._tasksBtnsView });
  else if (!root._btnsMounted) { root._btnsMounted = true; emkReactMount('tasksbuttons', root); }
  return true;
}

// The search box is React (frontend/src/pages/TasksSearch.jsx) when #taskSearchWrap carries
// data-react. The input keeps its id and its own value (filterTasks and the PDF read it);
// taskSearchSet writes whichever box is there and remembers the text, so a box React draws
// later starts with it (taskSearchInit).
let _taskSearchText = '';
function taskSearchSet(text) {
  _taskSearchText = text;
  const box = document.getElementById('taskSearch');
  if (box) box.value = text;
}
function taskSearchInit() { return _taskSearchText; }
function taskSearchTyped(text) { _taskSearchText = text; filterTasks(); }
function _taskSearchMount() {
  const root = document.getElementById('taskSearchWrap');
  if (root && root.dataset.react && !root._searchMounted) {
    // Whatever was typed into the fallback box carries over.
    const old = document.getElementById('taskSearch');
    if (old && old.value) _taskSearchText = old.value;
    root._searchMounted = true; emkReactMount('taskssearch', root);
  }
}

function clearTasksDateFilter() {
  const f = document.getElementById('tasksDateFrom');
  const t = document.getElementById('tasksDateTo');
  if (f) f.value = '';
  if (t) t.value = '';
  loadAllTasks();
}

function filterTasks() {
  allTasksPage = 1;
  // FMS rows are server-filtered by employee — re-fetch when the doer dropdown changes.
  if (tasksType === 'fms') return loadAllTasks();
  renderTasksTable();
}

// The status tabs are React (frontend/src/pages/TasksStatusTabs.jsx) when #tasksStatusTabRow
// carries data-react; the .tab-group inside it in app.html is the fallback. View: { active }.
let TASKS_STATUS_REACT = null;
function tasksStatusSetReact(fn) { TASKS_STATUS_REACT = fn; if (fn) fn({ active: taskStatusFilter }); }
function _tasksStatusReact() {
  const root = document.getElementById('tasksStatusTabRow');
  if (!root || !root.dataset.react) return false;
  if (TASKS_STATUS_REACT) TASKS_STATUS_REACT({ active: taskStatusFilter });
  else if (!root._tabsMounted) { root._tabsMounted = true; emkReactMount('tasksstatustabs', root); }
  return true;
}

function filterTaskStatus(status, el) {
  taskStatusFilter = status;
  allTasksPage = 1;
  // Only this row's tabs. It used to clear every .tab on the page, which took the
  // highlight off the type tab above as well (fixed 2026-11-07).
  if (!_tasksStatusReact()) {
    document.querySelectorAll('#tasksStatusTabRow .tab').forEach(t=>t.classList.remove('active'));
    el.classList.add('active');
  }
  renderTasksTable();
}

function _buildFmsRowHtml(t) {
  const lateBadge = t.isLate
    ? `<span style="font-size:10px;background:#fef2f2;color:#dc2626;padding:2px 8px;border-radius:10px;font-weight:700;border:1px solid #fecaca">⏰ Late</span>`
    : `<span style="font-size:10px;background:#f0fdf4;color:#16a34a;padding:2px 8px;border-radius:10px;font-weight:700;border:1px solid #bbf7d0">✅ On Track</span>`;
  let dateCell;
  if (t.due_date) {
    const datePart = fmtDate(t.due_date);
    const timePart = t.planTime ? `<span style="color:#64748b;font-size:11px;font-weight:500;display:block;margin-top:1px">🕒 ${dtEscape(t.planTime)}</span>` : '';
    dateCell = `<span style="${t.isLate?'color:#dc2626;font-weight:700':''}">${datePart}</span>${timePart}`;
  } else {
    dateCell = `<span style="color:#94a3b8;font-size:12px">${dtEscape(t.planValue||'—')}</span>`;
  }
  const detailsHtml = (Array.isArray(t.details) && t.details.length)
    ? t.details.map(d => `<div style="display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.45">
        <span style="font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.3px;white-space:nowrap">${dtEscape(d.header||'—')}:</span>
        <span style="color:#1e293b">${dtEscape(d.value||'—')}</span>
      </div>`).join('')
    : '<span style="color:#94a3b8;font-size:12px">—</span>';
  const refArg = JSON.stringify({ fmsId: t.fmsId, stepId: t.stepId, rowNumber: t.rowNumber }).replace(/"/g, '&quot;');
  return `<tr>
    <td style="vertical-align:top">
      <div style="font-weight:700;color:#0f172a;font-size:13.5px">${dtEscape(t.fmsName||'')}</div>
      <div style="color:#64748b;font-size:11px;margin-top:2px">↳ ${dtEscape(t.stepName||'')}</div>
      <div style="color:#94a3b8;font-size:11px;margin-top:3px">Doer: ${dtEscape(t.doer||'—')}</div>
    </td>
    <td style="vertical-align:top;max-width:380px">${detailsHtml}</td>
    <td style="vertical-align:top;white-space:nowrap">
      <div>${dateCell}</div>
      <div style="margin-top:4px">${lateBadge}</div>
    </td>
    <td style="vertical-align:top;white-space:nowrap">
      <button class="action-btn done" onclick='openFmsDoneFromRow(${refArg})' title="Mark this FMS row done">✅ Done</button>
      <button class="action-btn" style="background:#eff6ff;color:#1d4ed8;padding:4px 8px;margin-left:4px" onclick='openFmsTaskFromRow(${refArg})' title="Open in FMS Tasks page">Open</button>
    </td>
  </tr>`;
}

async function openFmsTaskFromRow(ref) {
  try {
    if (!ref || !ref.fmsId) return;
    navigate('fms-tasks', document.getElementById('nav-fms-tasks'));
    // Waits for the FMS list (fms.js) to arrive, then picks this FMS in it.
    for (let tries = 0; tries < 20; tries++) {
      if (fmsTasksHas(ref.fmsId)) {
        await fmsTasksPick(ref.fmsId);
        return;
      }
      await new Promise(r => setTimeout(r, 100));
    }
  } catch(e) { console.error(e); }
}

// Mark Done directly from the All Tasks → FMS row — opens the existing FMS Done
// modal in place (no navigation away from All Tasks).
async function openFmsDoneFromRow(ref) {
  // Reading the step's rows from the sheet takes a moment; one at a time.
  const btn = _doneButtonFromEvent();
  if (!_doneStart(btn)) return;
  try {
    if (!ref || !ref.fmsId || !ref.stepId || !ref.rowNumber) {
      showToast('Missing FMS row reference', 'error');
      return;
    }

    // Set the active FMS / step so saveFMSDone() and the modal pick them up.
    fmsTasksActiveFmsId = Number(ref.fmsId);
    fmsTasksActiveStepId = Number(ref.stepId);

    // Fetch step config (for extraRows) and step rows (for row data) in parallel.
    const [stepsData, rowsData] = await Promise.all([
      api(`/api/fms-tasks/${ref.fmsId}`),
      api(`/api/fms-tasks/${ref.fmsId}/steps/${ref.stepId}/rows`)
    ]);

    if (stepsData?.error) { showToast(stepsData.error, 'error'); return; }
    if (rowsData?.error)  { showToast(rowsData.error,  'error'); return; }

    const steps = stepsData?.steps || [];
    const step = steps.find(s => Number(s.id) === Number(ref.stepId));
    if (step && !(step.isMyStep || ME.role === 'admin')) {
      showToast('This FMS step is not assigned to you', 'error');
      return;
    }
    window._fmsAllSteps = steps;
    window._fmsActiveStepData = step || null;

    const rows = rowsData?.rows || [];
    const idx = rows.findIndex(r => Number(r.sheetRowNumber) === Number(ref.rowNumber));
    if (idx < 0) {
      showToast('Row already completed or not pending anymore', 'error');
      // Refresh All Tasks so the stale row drops out of view.
      if (typeof loadAllTasks === 'function') loadAllTasks();
      return;
    }
    window._fmsCurrentRows = rows;

    openFMSDoneModal(idx);
  } catch(e) { console.error(e); showToast('Could not open Done modal: ' + e.message, 'error'); }
  finally { _doneEnd(btn); }
}

// Under the done date of a delegation task finished late: its reason, or a
// "reason missing" tag with Add reason for the doer, the assigner or an admin.
function _delayCellHtml(t) {
  if (!t || t.type !== 'delegation' || t.status !== 'completed' || !t.completed_on || !t.due_date || t.completed_on <= t.due_date) return '';
  const days = Math.round((new Date(t.completed_on + 'T00:00:00') - new Date(t.due_date + 'T00:00:00')) / 86400000);
  if (t.delay_reason) {
    return `<div style="font-size:10px;color:#b45309;font-weight:600;margin-top:2px;white-space:normal;max-width:180px" title="${esc(t.delay_reason)}">⏱ ${days} day${days === 1 ? '' : 's'} late · <span style="color:#64748b;font-weight:500">${esc(t.delay_reason.length > 40 ? t.delay_reason.slice(0, 40) + '…' : t.delay_reason)}</span></div>`;
  }
  if (!taskNeedsDelayReason(t)) return '';
  const mayAdd = ME.role === 'admin' || ME.role === 'pc' || canDo('admin_tasks')
    || String(t.assigned_to) === String(ME.id) || String(t.assigned_by) === String(ME.id);
  return `<div style="margin-top:3px;white-space:nowrap" onclick="event.stopPropagation()">
    <span style="font-size:10px;color:#b91c1c;font-weight:700;background:#fee2e2;padding:1px 6px;border-radius:8px">⚠ ${days}d late, reason missing</span>
    ${mayAdd ? `<button class="action-btn revise" style="margin-left:4px;padding:2px 8px;font-size:10px" onclick="addDelayReason(${t.id})">Add reason</button>` : ''}
  </div>`;
}

function _buildTaskRowHtml(t, ctx) {
  const { isAdmin, isDelegateByMe, isClickable, showClientCol } = ctx;
  if (t.type === 'fms' || tasksType === 'fms') return _buildFmsRowHtml(t);
  const isCompleted = t.status === 'completed';
  const isWaiting = t.waiting_approval == 1;
  const isChecklist = tasksType === 'checklist';
  // Client Tasks are delegation rows under the hood — edit/status calls must
  // target the 'delegation' table, not the synthetic 'clienttasks' tab name.
  // "Delegate by Me" now carries both tables, so a row's buttons must follow
  // the ROW's type, not the tab's -- deleting a checklist as a delegation
  // would look for it in the wrong table and silently find nothing.
  const editType = isDelegateByMe ? (t.type || 'delegation')
                 : tasksType === 'clienttasks' ? 'delegation' : tasksType;
  if (isClickable) window._taskDetailMap[t.id] = t;

  // A checklist you set for someone else is yours to manage, the same as a
  // delegation you gave. This test named only the delegation tabs, so on the
  // Checklist tab the assigner saw neither Edit nor Delete -- while the server
  // allows both: canModifyTask asks "are you admin, HOD, admin_tasks, or the
  // assigner", and never which tab you are looking at. So the person who set a
  // recurring checklist had to ask an admin to delete their own series. The
  // doer still sees nothing, which is what the server says too.
  const isMyDelegation = (tasksType === 'delegation' || tasksType === 'checklist' || isDelegateByMe || tasksType === 'clienttasks') && String(t.assigned_by) === String(ME.id);
  const canEditThis   = (isAdmin || isDelegateByMe || isMyDelegation) && canDo('edit_task');
  const canDeleteThis = (isAdmin || isDelegateByMe || isMyDelegation) && canDo('delete_task');
  const canReopenThis = canDo('reopen_task');
  const hasFullCtrl   = canEditThis || canDeleteThis;
  const actionBtns = hasFullCtrl ? `
    ${canEditThis  ? `<button class="action-btn edit" style="padding:4px 7px" onclick="openEditTask(${t.id},'${editType}')" title="Edit">✏️</button>` : ''}
    ${canDeleteThis? `<button class="action-btn delete" style="padding:4px 7px;margin-left:3px" onclick="deleteTask(${t.id},'${editType}')" title="Delete">🗑</button>` : ''}
    <button class="action-btn" style="background:#eff6ff;color:#1d4ed8;padding:4px 7px;margin-left:3px" onclick="openComments(${t.id},'${editType}')" title="Comments">💬</button>
    ${!isDelegateByMe && !isCompleted && !isWaiting ? `<button class="action-btn done" style="margin-left:3px" onclick="updateStatus(${t.id},'completed','alltasks','${editType}')">Done</button>` : ''}
    ${!isDelegateByMe && !isChecklist && !isCompleted && !isWaiting ? `<button class="action-btn revise" style="margin-left:3px" onclick="openReviseModal(${t.id},'${editType}')">Revise</button>` : ''}
    ${!isDelegateByMe && !isChecklist && !isCompleted && !isWaiting && t.status !== 'hold' ? `<button class="action-btn" style="margin-left:3px;background:#f1f5f9;color:#475569" onclick="holdTask(${t.id},'${editType}')" title="The client has stopped this work">⏸ Hold</button>` : ''}
    ${isCompleted && canReopenThis ? `<button class="action-btn reopen" style="margin-left:3px" onclick="reopenTask(${t.id},'alltasks','${editType}')" title="Reopen — mark as not done">↩ Reopen</button>` : ''}
    ${isWaiting ? `<span style="font-size:11px;color:#f59e0b;font-weight:600;margin-left:4px">⏳ Waiting</span>` : ''}
  ` : `
    <button class="action-btn" style="background:#eff6ff;color:#1d4ed8;padding:4px 7px" onclick="openComments(${t.id},'${editType}')" title="Comments">💬</button>
    ${!isDelegateByMe && !isCompleted && !isWaiting ? `
      <button class="action-btn done" style="margin-left:3px" onclick="updateStatus(${t.id},'completed','alltasks','${editType}')">Done</button>
      ${!isChecklist ? `<button class="action-btn revise" style="margin-left:3px" onclick="openReviseModal(${t.id},'${editType}')">Revise</button>` : ''}
      ${!isChecklist && t.status !== 'hold' ? `<button class="action-btn" style="margin-left:3px;background:#f1f5f9;color:#475569" onclick="holdTask(${t.id},'${editType}')" title="The client has stopped this work">⏸ Hold</button>` : ''}
    ` : ''}
    ${isCompleted && canReopenThis ? `<button class="action-btn reopen" style="margin-left:3px" onclick="reopenTask(${t.id},'alltasks','${editType}')" title="Reopen — mark as not done">↩ Reopen</button>` : ''}
    ${isWaiting ? `<span style="font-size:11px;color:#f59e0b;font-weight:600;margin-left:4px">⏳ Waiting Approval</span>` : ''}
  `;
  const clientCell = showClientCol
    ? `<td style="white-space:nowrap;font-size:12px">${t.client_name ? `<span style="background:#fff7ed;color:#c2410c;padding:2px 7px;border-radius:6px;font-weight:600">🏢 ${dtEscape(t.client_name)}</span>` : '<span style="color:#94a3b8">—</span>'}</td>`
    : '';
  const trClick = isClickable
    ? `onclick="openTaskDetail(window._taskDetailMap[${t.id}])" style="cursor:pointer" title="Click to view details"`
    : '';
  const subtaskBadge = (Number(t.subtasks_done||0) + Number(t.subtasks_pending||0)) > 0
    ? `<div style="margin-top:3px">
        ${Number(t.subtasks_done||0)   ? `<span style="font-size:10px;color:#15803d;font-weight:700;background:#dcfce7;padding:1px 6px;border-radius:8px">✅ ${t.subtasks_done} done</span>` : ''}
        ${Number(t.subtasks_pending||0)? `<span style="font-size:10px;color:#b91c1c;font-weight:700;background:#fee2e2;padding:1px 6px;border-radius:8px;margin-left:4px">⏳ ${t.subtasks_pending} pending</span>` : ''}
      </div>`
    : '';
  return `<tr ${trClick}>
    <td style="white-space:nowrap;padding-right:12px" onclick="event.stopPropagation()">${actionBtns}</td>
    <td>${esc(t.description||'')}${subtaskBadge}</td>
    <td style="white-space:nowrap">${esc(t.assignedToName||'')}</td>
    <td style="white-space:nowrap">${esc((t.assignedByName && t.assignedByName.trim() && t.assignedByName !== '—') ? t.assignedByName : 'Simran Gurnani')}</td>
    <td style="white-space:nowrap">${fmtDate(t.due_date||'')||''}${t.delegated_on ? `<div style="font-size:10px;color:#94a3b8;font-weight:500;margin-top:2px">Given ${fmtDate(t.delegated_on)}</div>` : ''}</td>
    <td style="white-space:nowrap;color:#16a34a;font-weight:600">${(t.status === 'completed' && t.completed_on) ? fmtDate(t.completed_on) : '<span style="color:#cbd5e1;font-weight:500">—</span>'}${_delayCellHtml(t)}</td>
    ${clientCell}
    <td style="color:#64748b;max-width:220px;word-break:break-word;overflow-wrap:anywhere;font-size:12px">${esc(t.remarks||'—')}</td>
    <td style="white-space:nowrap"><span class="status-badge ${['pending','completed','revised'].includes(t.status)?t.status:'pending'}">${t.status==='revised'?'Revised':t.status.charAt(0).toUpperCase()+t.status.slice(1)}</span></td>
  </tr>`;
}

// Which doer groups are expanded — keyed by "userId|name". Kept across
// re-renders so completing a task (Done → reload) doesn't collapse the group
// the user is working inside.
const _tgOpenKeys = new Set();

function toggleTaskGroup(headerEl) {
  const section = headerEl.closest('.tg-section');
  if (!section) return;
  section.classList.toggle('open');
  const key = section.dataset.tgKey;
  if (key != null) {
    if (section.classList.contains('open')) _tgOpenKeys.add(key);
    else _tgOpenKeys.delete(key);
  }
}

// The list in #tasksContent is React (frontend/src/pages/AllTasks.jsx) when it
// carries data-react; the HTML builders here are the fallback. React gets the
// filtered rows (or the Awaiting Date answer) on every render, keeps a group's
// open state through atTgOpen and turns pages through atGoPage.
let AT_LIST_REACT = null, _atListWanted = null;
function atListSetReact(fn) { AT_LIST_REACT = fn; if (fn && _atListWanted) { const w = _atListWanted; _atListWanted = null; fn(w); } }
function _atListReact(data) {
  const root = document.getElementById('tasksContent');
  if (!root || !root.dataset.react) return false;
  if (AT_LIST_REACT) AT_LIST_REACT(data); else { _atListWanted = data; emkReactMount('alltasks', root); }
  return true;
}
function atTgOpen(key, open) { if (open) _tgOpenKeys.add(key); else _tgOpenKeys.delete(key); }
function atGoPage(n) { allTasksPage = n; renderTasksTable(); }

function tgSetAll(open) {
  document.querySelectorAll('#tasksContent .tg-section').forEach(s => {
    s.classList.toggle('open', open);
    const k = s.dataset.tgKey;
    if (k != null) { if (open) _tgOpenKeys.add(k); else _tgOpenKeys.delete(k); }
  });
}

function renderTasksTable() {
  const isAdmin = ME.role==='admin' || ME.role==='hod' || canDo('admin_tasks'); // HOD gets admin-like view
  const isPC    = ME.role==='pc';
  const useGroupView = isAdmin || isPC; // PC also sees everyone's tasks, group it too.
  const search = (document.getElementById('taskSearch')?.value||'').toLowerCase();
  const userFilterVal = document.getElementById('tasksUserFilter')?.value || 'all';
  const dateFrom = document.getElementById('tasksDateFrom')?.value || '';
  const dateTo = document.getElementById('tasksDateTo')?.value || '';
  const container = document.getElementById('tasksContent');

  const _todayStr = new Date().toISOString().split('T')[0];
  // "Upcoming" = open work due later this month. Pulled out so both tabs test
  // the exact same condition -- Pending below EXCLUDES it, Upcoming IS it.
  // It used to only be added to Upcoming's own condition, which cannot make
  // the two tabs disjoint: Pending had no date test at all, so anything
  // Upcoming claimed (due later this month) matched Pending too and showed
  // in both (reported 2026-12-11, a checklist row due 30/31-12-2026).
  const isUpcoming = t => (t.status === 'pending' || t.status === 'revised')
    && t.due_date && t.due_date > _todayStr && t.due_date.slice(0,7) === _todayStr.slice(0,7);
  // "Upcoming" (the later-months one, 2026-12-12): a recurring checklist row
  // due next month or beyond had nowhere to go but Pending, since Upcoming
  // above is capped to this calendar month on purpose. Same idea, one month
  // boundary pushed out -- anything whose due month is strictly AFTER this
  // one, no matter how far out. String comparison on 'YYYY-MM' sorts the same
  // as calendar order, so this needs no date arithmetic.
  const isUpcomingLater = t => (t.status === 'pending' || t.status === 'revised')
    && t.due_date && t.due_date.slice(0,7) > _todayStr.slice(0,7);
  let tasks = allTasksData.filter(t => {
    // "Pending" tab includes revised rows — revise/pending are treated as one bucket of open work.
    const matchStatus = taskStatusFilter === 'all'
      || (taskStatusFilter === 'pending' && (t.status === 'pending' || t.status === 'revised') && !isUpcoming(t) && !isUpcomingLater(t))
      || (taskStatusFilter === 'upcoming' && isUpcoming(t))
      || (taskStatusFilter === 'upcomingLater' && isUpcomingLater(t))
      // Finished late with no delay reason yet (delegation, since DELAY_REASON_FROM).
      || (taskStatusFilter === 'reasonmissing' && taskNeedsDelayReason(t))
      // Catch-all for any other tab whose name is itself a status ('completed',
      // 'hold', ...). 'pending'/'upcoming'/'upcomingLater' are excluded here --
      // they have their own clauses above, and 'pending' is ALSO a real
      // t.status value, so this catch-all would otherwise re-admit an
      // excluded pending row into the Pending tab regardless of the checks
      // above, which is exactly how the first fix's duplicate survived.
      || (taskStatusFilter !== 'pending' && taskStatusFilter !== 'upcoming' && taskStatusFilter !== 'upcomingLater' && t.status === taskStatusFilter);
    const matchSearch = !search ||
      (t.description||'').toLowerCase().includes(search) ||
      (t.client_name||'').toLowerCase().includes(search) ||
      (t.assignedToName||'').toLowerCase().includes(search) ||
      (t.assignedByName||'').toLowerCase().includes(search) ||
      (t.due_date||'').includes(search) ||
      (t.remarks||'').toLowerCase().includes(search) ||
      (t.status||'').toLowerCase().includes(search) ||
      (t.priority||'').toLowerCase().includes(search);
    // FMS rows are pre-filtered server-side by employee; skip the client-side ID match for them.
    const matchUser = tasksType === 'fms' || userFilterVal === 'all' || String(t.assignedToId || t.assigned_to) === String(userFilterVal);
    const matchDateFrom = !dateFrom || (t.due_date && t.due_date >= dateFrom);
    const matchDateTo = !dateTo || (t.due_date && t.due_date <= dateTo);
    return matchStatus && matchSearch && matchUser && matchDateFrom && matchDateTo;
  });
  // Who-gave summary and PDF over exactly these rows (tasks-report.js).
  if (typeof atReportRender === 'function') atReportRender(tasks);

  // React draws the list (frontend/src/pages/AllTasks.jsx); the page number
  // stays here, so a kept page that ran past the end is pulled back first.
  if (!useGroupView && tasks.length) {
    const pages = Math.ceil(tasks.length / ALL_TASKS_PAGE_SIZE);
    if (allTasksPage > pages) allTasksPage = Math.max(1, pages);
  }
  if (_atListReact({ kind: 'list', tasks, tasksType, isAdmin, useGroupView,
    page: allTasksPage, pageSize: ALL_TASKS_PAGE_SIZE, openKeys: [..._tgOpenKeys] })) return;

  if (!tasks.length) {
    container.innerHTML = `<div class="empty tasks-slide-in" style="background:#fff;border-radius:12px;border:1px solid #e2e8f0;">No tasks found</div>`;
    return;
  }

  const isDelegateByMe = tasksType === 'delegatebyme';
  const isClientTasksView = tasksType === 'clienttasks';
  const isClickable = tasksType === 'delegation' || isDelegateByMe || isClientTasksView;
  if (isClickable) window._taskDetailMap = {};
  const showClientCol = tasksType === 'delegation' || tasksType === 'delegatebyme' || tasksType === 'checklist';
  const ctx = { isAdmin, isDelegateByMe, isClickable, showClientCol };

  const tableHeadHtml = tasksType === 'fms'
    ? `<thead><tr>
        <th style="white-space:nowrap">FMS — Step</th>
        <th>Details</th>
        <th style="white-space:nowrap">Planned Date</th>
        <th style="white-space:nowrap">Action</th>
      </tr></thead>`
    : `<thead><tr>
        <th style="white-space:nowrap">Action</th>
        <th>Desc</th>
        <th>Doer</th>
        <th>Assignee</th>
        <th>Date</th>
        <th style="white-space:nowrap">Completed</th>
        ${showClientCol ? '<th>Client</th>' : ''}
        <th>Remarks</th>
        <th>Status</th>
      </tr></thead>`;

  // ── ADMIN / HOD / PC: group by doer name, collapsed-by-default accordion ───
  if (useGroupView) {
    const groups = new Map();
    for (const t of tasks) {
      // Client Tasks tab groups by the CLIENT the work is for; every other tab
      // groups by the doer (the staff member the task is assigned to).
      const key = isClientTasksView
        ? `client|${t.client_id || ''}|${t.client_name || '—'}`
        : `${t.assigned_to || ''}|${t.assignedToName || '—'}`;
      const gname = isClientTasksView ? (t.client_name || '—') : (t.assignedToName || '—');
      if (!groups.has(key)) groups.set(key, { key, name: gname, userId: isClientTasksView ? '' : (t.assigned_to || ''), tasks: [] });
      groups.get(key).tasks.push(t);
    }
    // The logged-in user's own group is pinned to the top; deleted-user groups
    // (tasks whose doer no longer exists) sink to the bottom; the rest stay A-Z.
    const _isMe = (g) => String(g.userId) === String(ME.id);
    const _isDeleted = (g) => /deleted user|\(removed\)$/.test(g.name || '');
    const sortedGroups = [...groups.values()].sort((a,b) =>
      (_isMe(b) - _isMe(a)) ||
      (_isDeleted(a) - _isDeleted(b)) ||
      a.name.localeCompare(b.name));
    // If a doer filter is active, auto-expand that single group.
    const autoOpen = sortedGroups.length === 1;

    const sectionsHtml = sortedGroups.map((g, idx) => {
      const rows = g.tasks.map(t => _buildTaskRowHtml(t, ctx)).join('');
      const pending = g.tasks.filter(t => t.status === 'pending').length;
      const completed = g.tasks.filter(t => t.status === 'completed').length;
      const revised = g.tasks.filter(t => t.status === 'revised').length;
      const isOpen = autoOpen || _tgOpenKeys.has(g.key);
      return `<div class="tg-section ${isOpen ? 'open' : ''}" data-tg-key="${dtEscape(g.key)}">
        <button type="button" class="tg-head" onclick="toggleTaskGroup(this)" aria-expanded="${isOpen}">
          <span class="tg-caret">▶</span>
          <span class="tg-ava">${dtEscape(String(g.name || '').split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase())}</span>
          <span class="tg-name">${dtEscape(g.name)}</span>
          <span class="tg-counts">
            <span class="tg-count tg-count-total">${g.tasks.length} total</span>
            ${pending   ? `<span class="tg-count tg-count-pending">${pending} pending</span>` : ''}
            ${completed ? `<span class="tg-count tg-count-done">${completed} done</span>` : ''}
            ${revised   ? `<span class="tg-count tg-count-revised">${revised} revised</span>` : ''}
          </span>
        </button>
        <div class="tg-body">
          <div class="flat-tasks-scroll">
            <table style="min-width:${showClientCol ? '820px' : '700px'};width:100%">
              ${tableHeadHtml}
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
      </div>`;
    }).join('');

    container.innerHTML = `
      <div class="tg-toolbar">
        <span class="tg-summary">${sortedGroups.length} ${isClientTasksView ? (sortedGroups.length === 1 ? 'client' : 'clients') : (sortedGroups.length === 1 ? 'doer' : 'doers')} · ${tasks.length} tasks</span>
        <button type="button" class="tg-mini-btn" onclick="tgSetAll(true)">Expand all</button>
        <button type="button" class="tg-mini-btn" onclick="tgSetAll(false)">Collapse all</button>
      </div>
      <div class="tg-list tasks-slide-in">${sectionsHtml}</div>`;
    return;
  }

  // ── Regular users: single flat table, paginated, always open ───────────
  const totalPages = Math.ceil(tasks.length / ALL_TASKS_PAGE_SIZE);
  // A kept page (see _atRestoreView) can run past the end once rows drop out.
  if (allTasksPage > totalPages) allTasksPage = Math.max(1, totalPages);
  const pageTasks = tasks.slice((allTasksPage-1)*ALL_TASKS_PAGE_SIZE, allTasksPage*ALL_TASKS_PAGE_SIZE);
  const pageRows = pageTasks.map(t => _buildTaskRowHtml(t, ctx)).join('');

  const paginationHtml = totalPages > 1 ? `
    <div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:12px;border-top:1px solid #f1f5f9;font-size:13px;color:#64748b">
      <button onclick="if(allTasksPage>1){allTasksPage--;renderTasksTable();}"
        style="padding:4px 12px;border:1.5px solid #e2e8f0;border-radius:6px;background:#fff;cursor:pointer;font-size:12px;${allTasksPage===1?'opacity:.4;cursor:not-allowed;pointer-events:none;':''}" >
        ◀ Prev
      </button>
      <span>Page <strong>${allTasksPage}</strong> of <strong>${totalPages}</strong> &nbsp;(${tasks.length} tasks)</span>
      <button onclick="if(allTasksPage<${totalPages}){allTasksPage++;renderTasksTable();}"
        style="padding:4px 12px;border:1.5px solid #e2e8f0;border-radius:6px;background:#fff;cursor:pointer;font-size:12px;${allTasksPage===totalPages?'opacity:.4;cursor:not-allowed;pointer-events:none;':''}" >
        Next ▶
      </button>
    </div>` : '';

  container.innerHTML = `
    <div class="flat-tasks-table tasks-slide-in">
      <div class="flat-tasks-scroll">
        <table style="min-width:${showClientCol ? '820px' : '700px'};width:100%">
          ${tableHeadHtml}
          <tbody>${pageRows}</tbody>
        </table>
      </div>
      ${paginationHtml}
    </div>`;
}

// ── Awaiting Date tab ────────────────────────────────────────────────────────
// Department > employee > tasks, both levels collapsed on open so the shape of
// the problem reads before the detail does. Rows leave this list on their own:
// the query asks for due_date IS NULL, so the moment a date is set the task is
// simply not returned any more — nothing here has to remove it.
function renderAwaitingDate(data) {
  const el = document.getElementById('tasksContent');
  if (!el) return;
  if (_atListReact({ kind: 'awaiting', data })) return;
  const depts = (data && data.departments) || [];
  if (data && data.error) {
    el.innerHTML = `<div class="empty" style="color:#dc2626">${esc(data.error)}</div>`;
    return;
  }
  if (!depts.length) {
    el.innerHTML = `<div class="empty">Every open task has a due date. Nothing is waiting.</div>`;
    return;
  }
  const total = data.total || 0;
  el.innerHTML = `
    <div class="awd-head">
      <b>${total}</b> open task${total === 1 ? '' : 's'} with no due date
      · across ${depts.length} department${depts.length === 1 ? '' : 's'}
    </div>
    ${depts.map((d, di) => `
      <div class="awd-dept">
        <div class="awd-dept-head" onclick="awdToggle('awd-d-${di}',this)">
          <span class="awd-caret">▸</span>
          <span class="awd-dept-name">${dtEscape(d.name)}</span>
          <span class="awd-count">${d.count}</span>
        </div>
        <div class="awd-dept-body" id="awd-d-${di}">
          ${d.doers.map((u, ui) => `
            <div class="awd-doer">
              <div class="awd-doer-head" onclick="awdToggle('awd-u-${di}-${ui}',this)">
                <span class="awd-caret">▸</span>
                <span class="awd-doer-name">${dtEscape(u.name)}</span>
                <span class="awd-count">${u.tasks.length}</span>
              </div>
              <div class="awd-doer-body" id="awd-u-${di}-${ui}">
                <table class="awd-table">
                  <thead><tr>
                    <th style="width:110px">Type</th>
                    <th>Description</th>
                    <th style="width:110px">Given</th>
                    <th style="width:34%">Reason</th>
                  </tr></thead>
                  <tbody>
                    ${u.tasks.map(t => `
                      <tr>
                        <td><span class="awd-type">${dtEscape(t.type)}</span></td>
                        <td>${dtEscape(t.description)}</td>
                        <td class="awd-date">${t.given_on ? fmtDate(t.given_on) : '—'}</td>
                        <td>${t.reason
                              ? `<span class="awd-reason">${dtEscape(t.reason)}</span>`
                              : `<span class="awd-noreason">—</span>`}</td>
                      </tr>`).join('')}
                  </tbody>
                </table>
              </div>
            </div>`).join('')}
        </div>
      </div>`).join('')}`;
}

function awdToggle(id, head) {
  const body = document.getElementById(id);
  if (!body) return;
  const open = body.classList.toggle('open');
  const caret = head?.querySelector('.awd-caret');
  if (caret) caret.textContent = open ? '▾' : '▸';
}

// The type tabs are React (frontend/src/pages/TasksTabs.jsx) when #tasksTabsRoot carries
// data-react; the .tab-group inside it in app.html is the fallback.
// View: { active, dbm, clients, awaiting } — the last three null until loadAllTasks decides.
let TASKS_TABS_REACT = null;
const _tasksTabsView = { active: 'delegation', dbm: null, clients: null, awaiting: null };
function tasksTabsSetReact(fn) { TASKS_TABS_REACT = fn; if (fn) fn({ ..._tasksTabsView }); }
function _tasksTabsReact(patch) {
  const root = document.getElementById('tasksTabsRoot');
  if (!root || !root.dataset.react) return false;
  Object.assign(_tasksTabsView, patch);
  if (TASKS_TABS_REACT) TASKS_TABS_REACT({ ..._tasksTabsView });
  else if (!root._tabsMounted) { root._tabsMounted = true; emkReactMount('taskstabs', root); }
  return true;
}

function tasksTab(type, el) {
  tasksType = type;
  if (!_tasksTabsReact({ active: type })) {
    document.querySelectorAll('#tasksTypeTabGroup .tab').forEach(t=>t.classList.remove('active'));
    el.classList.add('active');
  }
  withPageLoader(loadAllTasks);
}

// Routes the "+ Assign Task" button to the right form based on the current type tab.
function openAssignForActiveTab() {
  if (tasksType === 'checklist') return openChecklist();
  // delegation / delegate-by-me / fms all default to the Delegate flow.
  return openDelegate();
}

function openTaskDetail(t) {
  if (_taskPopReact('detail', [t])) return;
  const priorityColors = { urgent:'#dc2626', high:'#ea580c', medium:'#d97706', low:'#16a34a' };
  const statusLabels = { pending:'Pending', completed:'Completed', revised:'Revised', transferred:'Transferred' };
  const row = (label, value) => value
    ? `<div style="display:flex;gap:10px;align-items:flex-start;border-bottom:1px solid #f1f5f9;padding-bottom:10px">
        <span style="min-width:110px;color:#64748b;font-size:12px;font-weight:600;padding-top:1px">${label}</span>
        <span style="flex:1;word-break:break-word;overflow-wrap:anywhere">${value}</span>
      </div>`
    : '';
  const urlVal = t.url
    ? `<a href="${dtEscape(t.url)}" target="_blank" rel="noopener" style="color:#2563eb;text-decoration:underline;word-break:break-all">${dtEscape(t.url)}</a>`
    : null;
  const priorityBadge = t.priority
    ? `<span style="background:${priorityColors[t.priority]||'#64748b'}22;color:${priorityColors[t.priority]||'#64748b'};padding:2px 9px;border-radius:5px;font-weight:600;font-size:12px">${t.priority.charAt(0).toUpperCase()+t.priority.slice(1)}</span>`
    : null;
  const statusBadge = (t.waiting_approval == 1)
    ? `<span class="status-badge revised" style="font-size:12px">⏳ Revision Requested — awaiting approval</span>`
    : (t.status
      ? `<span class="status-badge ${t.status}" style="font-size:12px">${statusLabels[t.status]||t.status}</span>`
      : null);

  // What we still need FROM the client to finish this. Goes to their WhatsApp
  // group in the next digest, so it needs a deadline — and the task must have
  // its own due date first, since the ask cannot outlive it.
  const askSection = (t.type === 'delegation' && t.id && t.client_id) ? `
    <div style="margin-top:14px;padding-top:14px;border-top:1px solid #e2e8f0">
      <div style="font-size:12px;font-weight:700;color:#0f172a;margin-bottom:8px">📥 Needed from client</div>
      ${t.due_date ? `
        <input type="text" id="tdAskNote" value="${dtEscape(t.client_ask || '')}"
               placeholder="e.g. Standard hours sheet not received"
               style="width:100%;padding:7px 10px;border:1px solid #e2e8f0;border-radius:6px;font-size:12.5px;outline:none"/>
        <div style="display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap">
          <span style="font-size:11px;color:#64748b;font-weight:600">Needed by</span>
          <input type="date" id="tdAskDate" max="${dtEscape(t.due_date || '')}" value="${dtEscape(t.client_ask_date || '')}"
                 style="padding:5px 8px;border:1px solid #e2e8f0;border-radius:6px;font-size:12px"/>
          <select id="tdAskTime"
                 style="padding:5px 8px;border:1px solid #e2e8f0;border-radius:6px;font-size:12px;background:#fff">
            ${tdAskTimeOptions(t.client_ask_time || '')}
          </select>
          <span style="font-size:11px;color:#94a3b8">IST</span>
          <button class="action-btn" style="padding:4px 11px;font-size:11px" onclick="saveClientAsk(${t.id})">Save</button>
        </div>
        <div style="font-size:11px;color:#94a3b8;margin-top:5px">Cannot be later than this task's own due date. Blank clears it.</div>
      ` : `<div style="font-size:12px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:8px 10px">
             Set this task's due date first — then you can record what you need from the client.
           </div>`}
    </div>` : '';

  const subtasksSection = (t.type === 'delegation' && t.id) ? `
    <div style="margin-top:14px;padding-top:14px;border-top:1px solid #e2e8f0">
      <div style="font-size:12px;font-weight:700;color:#0f172a;margin-bottom:8px">🧩 Sub-tasks <span style="font-weight:500;color:#94a3b8">(added by client)</span></div>
      <div id="tdSubtasksList" style="overflow-x:auto;font-size:13px;color:#94a3b8">Loading…</div>
    </div>` : '';

  document.getElementById('tdTitle').textContent = '📋 ' + (t.description || 'Task Detail');
  document.getElementById('tdBody').innerHTML = [
    row('Description', dtEscape(t.description||'')),
    row('Doer', dtEscape(t.assignedToName||'')),
    row('Assigned By', dtEscape((t.assignedByName && t.assignedByName.trim() && t.assignedByName !== '—') ? t.assignedByName : 'Simran Gurnani')),
    row('Delegated On', fmtDate(t.delegated_on||'')),
    row('Due Date', fmtDate(t.due_date||'')),
    // Only rendered when there is something to show — row() drops a null, so a
    // task closed before completed_at existed simply has no Completed On line
    // instead of an empty or invented one.
    row('Completed On', (t.status === 'completed' && t.completed_on)
      ? `<span style="color:#16a34a;font-weight:600">${fmtDate(t.completed_on)}</span>`
      : null),
    row('Client', t.client_name ? `<span style="background:#fff7ed;color:#c2410c;padding:2px 8px;border-radius:6px;font-weight:600">🏢 ${dtEscape(t.client_name)}</span>` : null),
    row('Priority', priorityBadge),
    row('Status', statusBadge),
    row('Approval', t.approval === 'yes' ? '<span style="color:#16a34a;font-weight:600">Required</span>' : '<span style="color:#64748b">Not required</span>'),
    row('Remarks', t.remarks ? dtEscape(t.remarks) : null),
    ...(t.delay_reason ? [row('Delay reason', dtEscape(t.delay_reason))] : []),
    row('URL', urlVal || '<span style="color:#94a3b8">No URL</span>'),
  ].filter(Boolean).join('') + askSection + subtasksSection;
  document.getElementById('taskDetailModal').classList.add('open');
  if (t.type === 'delegation' && t.id) loadSubtasks(t.id);
}

async function loadSubtasks(taskId) {
  const wrap = document.getElementById('tdSubtasksList');
  if (!wrap) return;
  const r = await taskSubtasksGet(taskId);
  if (!wrap.isConnected) return; // modal closed before the fetch resolved
  if (r.error) { wrap.innerHTML = `<span style="color:#dc2626">${dtEscape(r.error)}</span>`; return; }
  const items = r.subtasks || [];
  if (!items.length) { wrap.innerHTML = `<span style="color:#94a3b8">No sub-tasks yet</span>`; return; }
  const priorityColors = { urgent: '#dc2626', high: '#ea580c', medium: '#d97706', low: '#16a34a' };
  const rows = items.map((s, i) => {
    const prColor = priorityColors[s.priority] || priorityColors.low;
    return `<tr style="border-bottom:1px solid #f1f5f9">
      <td style="padding:6px 8px;color:#94a3b8">${i + 1}</td>
      <td style="padding:6px 8px;color:#0f172a;word-break:break-word;${s.status==='completed'?'text-decoration:line-through;color:#94a3b8':''}">${dtEscape(s.description)}</td>
      <td style="padding:6px 8px;white-space:nowrap;color:#64748b">${fmtDate(s.created_at)}</td>
      <td style="padding:6px 8px;white-space:nowrap;color:#64748b">${s.completed_at ? fmtDate(s.completed_at) : '—'}</td>
      <td style="padding:6px 8px;color:${prColor};font-weight:600;text-transform:capitalize">${dtEscape(s.priority||'low')}</td>
      <td style="padding:6px 8px">${s.status==='completed'
        ? '<span style="font-size:10px;color:#15803d;font-weight:700;background:#dcfce7;padding:2px 8px;border-radius:8px">✓ Done</span>'
        : '<span style="font-size:10px;color:#b91c1c;font-weight:700;background:#fee2e2;padding:2px 8px;border-radius:8px">⏳ Pending</span>'}</td>
      <td style="padding:6px 8px;white-space:nowrap">
        <button class="action-btn" style="padding:1px 6px;font-size:11px;${s.status==='completed'?'':'opacity:.35'}" onclick="toggleSubtask(${s.id},${taskId},${s.status!=='completed'})" title="Mark done">✅</button>
        <button class="action-btn" style="padding:1px 6px;font-size:11px;margin-left:4px" onclick="deleteSubtask(${s.id},${taskId})" title="Delete">🗑️</button>
      </td>
    </tr>
    <tr style="border-bottom:1px solid #f1f5f9">
      <td></td>
      <td colspan="6" style="padding:0 8px 8px">
        <div style="display:flex;gap:6px;align-items:center">
          <input type="text" id="stRemark_${s.id}" value="${dtEscape(s.remarks || '')}"
                 placeholder="Remark — e.g. FMS sheet not sent by client"
                 style="flex:1;padding:5px 9px;border:1px solid #e2e8f0;border-radius:6px;font-size:11.5px;outline:none"/>
          <button class="action-btn" style="padding:3px 9px;font-size:11px" onclick="saveSubtaskRemark(${s.id},${taskId})">Save</button>
        </div>
      </td>
    </tr>`;
  }).join('');
  wrap.innerHTML = `<table style="width:100%;border-collapse:collapse;font-size:12px">
    <thead><tr style="text-align:left;color:#94a3b8;font-size:10.5px;text-transform:uppercase;letter-spacing:.3px">
      <th style="padding:4px 8px">S.No</th><th style="padding:4px 8px">Task</th><th style="padding:4px 8px">Date</th>
      <th style="padding:4px 8px">Done</th><th style="padding:4px 8px">Priority</th><th style="padding:4px 8px">Status</th><th style="padding:4px 8px">Action</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

// "Needed by" time as a scheduler-style dropdown instead of the raw time input.
// 30-minute slots, 6:00 AM–11:30 PM, each labelled in 12-hour with AM/PM. Option
// values stay "HH:MM" (24h) so saveClientAsk and the server parse them unchanged.
// A saved odd-minute time (e.g. 04:49) is kept as its own selected option so it
// is never silently dropped.
function tdAskTimeOptions(selected) {
  const sel = String(selected || '').slice(0, 5);
  return tdAskTimeList(selected).map(o => `<option value="${o.value}"${o.value && o.value === sel ? ' selected' : ''}>${o.label}</option>`).join('');
}
// The same slots as [{ value, label }], "Time —" first; the React pop-up's list.
function tdAskTimeList(selected) {
  const sel = String(selected || '').slice(0, 5);
  const label = (v) => {
    const [h, m] = v.split(':').map(Number);
    const period = h < 12 ? 'AM' : 'PM', h12 = h % 12 === 0 ? 12 : h % 12;
    return `${String(h12).padStart(2,'0')}:${String(m).padStart(2,'0')} ${period}`;
  };
  const slots = [];
  for (let mins = 6*60; mins <= 23*60 + 30; mins += 30) {
    slots.push(`${String(Math.floor(mins/60)).padStart(2,'0')}:${String(mins%60).padStart(2,'0')}`);
  }
  if (sel && !slots.includes(sel)) slots.unshift(sel);
  return [{ value: '', label: 'Time —' }, ...slots.map(v => ({ value: v, label: label(v) }))];
}

// Record what we still need from the client on this task. The server enforces
// the two rules (task must have a due date; the ask cannot fall after it), so a
// stale form here cannot slip past them.
async function saveClientAsk(taskId) {
  return taskClientAskSend(taskId, document.getElementById('tdAskNote')?.value || '',
    document.getElementById('tdAskDate')?.value || '', document.getElementById('tdAskTime')?.value || '');
}

// The client-ask save and the sub-task actions, shared by the old modal and
// the React one. Each answers true when the list should be re-read.
async function taskClientAskSend(taskId, note, byDate, byTime) {
  note = note.trim();
  const body = { note, byDate, byTime };
  const r = await api(`/api/tasks/${taskId}/client-ask`, 'PUT', body);
  if (r && r.error) { showToast(r.error, 'error'); return; }
  showToast(note ? 'Saved — goes to the client group in the next digest' : 'Cleared');
}

// Handler's note on why a sub-task is stuck. Sent without a status, so saving a
// remark never flips the sub-task's done/pending state. Blank clears it, which
// also drops it out of the client's pending digest.
async function saveSubtaskRemark(id, taskId) {
  const input = document.getElementById('stRemark_' + id);
  if (!input) return;
  if (await taskSubtaskRemarkSend(id, input.value)) loadSubtasks(taskId);
}
async function taskSubtaskRemarkSend(id, value) {
  value = value.trim();
  const r = await api(`/api/subtasks/${id}`, 'PUT', { remarks: value });
  if (r && r.error) { showToast(r.error, 'error'); return false; }
  showToast(value ? 'Remark saved' : 'Remark cleared');
  return true;
}

async function toggleSubtask(id, taskId, checked) {
  await taskSubtaskToggleSend(id, checked);
  loadSubtasks(taskId);
}
async function taskSubtaskToggleSend(id, checked) {
  const r = await api(`/api/subtasks/${id}`, 'PUT', { status: checked ? 'completed' : 'pending' });
  if (r.error) { showToast(r.error, 'error'); }
  return true;
}

async function deleteSubtask(id, taskId) {
  if (await taskSubtaskDeleteSend(id)) loadSubtasks(taskId);
}
async function taskSubtaskDeleteSend(id) {
  if (!await appConfirm('Delete this sub-task?')) return false;
  const r = await api(`/api/subtasks/${id}`, 'DELETE');
  if (r.error) { showToast(r.error, 'error'); return false; }
  return true;
}

function taskSubtasksGet(taskId) { return api(`/api/tasks/${taskId}/subtasks`); }

function toggleBlock(header) { header.nextElementSibling.classList.toggle('open'); }

// ══════════════════════════════════════════════════════
// TASK ACTIONS
// ══════════════════════════════════════════════════════
// ── Done clicks ──
// Marking a task done waits for the server and then reloads the list, which
// can take a few seconds. Until both are over, the clicked button shows it is
// working and any other Done click is turned away with a message. Without
// this, a second click, made because the first seemed to do nothing, could
// land on the next task, which had moved up into the same spot when the list
// reloaded, and complete that one too.
let _taskDoneBusy = false;
function _doneButtonFromEvent() {
  const t = window.event && window.event.target;
  return (t && t.closest && t.closest('button.action-btn')) || null;
}
function _doneStart(btn) {
  if (_taskDoneBusy) { showToast('Please wait, the last Done is still being saved.'); return false; }
  _taskDoneBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.dataset.doneLabel = btn.innerHTML;
    btn.innerHTML = '⏳ Saving…';
    const tr = btn.closest('tr');
    if (tr) tr.style.opacity = '.55';
  }
  return true;
}
function _doneEnd(btn) {
  _taskDoneBusy = false;
  if (btn && btn.isConnected) {
    btn.disabled = false;
    if (btn.dataset.doneLabel) btn.innerHTML = btn.dataset.doneLabel;
    const tr = btn.closest('tr');
    if (tr) tr.style.opacity = '';
  }
}

// Rebuilding the list after Done put every scroll back at the top and the page
// back to 1; these keep the user where they were.
function _atSaveView() {
  const box = document.getElementById('tasksContent');
  const scrollers = [];
  for (let el = box; el; el = el.parentElement) if (el.scrollTop) scrollers.push([el, el.scrollTop]);
  const se = document.scrollingElement;
  if (se && se.scrollTop) scrollers.push([se, se.scrollTop]);
  const inner = {};
  box?.querySelectorAll('.tg-section').forEach(s => {
    const sc = s.querySelector('.flat-tasks-scroll');
    if (sc && sc.scrollTop) inner[s.dataset.tgKey] = sc.scrollTop;
  });
  const flat = box?.querySelector('.flat-tasks-scroll:not(.tg-section *)');
  return { page: allTasksPage, scrollers, inner, flatTop: flat ? flat.scrollTop : 0 };
}
function _atRestoreView(v) {
  if (!v) return;
  if (v.page > 1 && allTasksPage !== v.page) { allTasksPage = v.page; renderTasksTable(); }
  const box = document.getElementById('tasksContent');
  box?.querySelectorAll('.tg-section').forEach(s => {
    const sc = s.querySelector('.flat-tasks-scroll');
    if (sc && v.inner[s.dataset.tgKey]) sc.scrollTop = v.inner[s.dataset.tgKey];
  });
  const flat = box?.querySelector('.flat-tasks-scroll:not(.tg-section *)');
  if (flat && v.flatTop) flat.scrollTop = v.flatTop;
  v.scrollers.forEach(([el, top]) => { el.scrollTop = top; });
}

// The reason a task was finished after its due date. Asked again until it is
// filled in; null when the user cancels.
async function askDelayReason(lateDays) {
  for (;;) {
    const v = await appPromptText(
      `This task is ${lateDays} day${lateDays === 1 ? '' : 's'} past its due date. Why was it late?`,
      { title: 'Reason for delay', placeholder: 'e.g. Waiting for the client\'s approval on the creatives', okLabel: 'Save & mark done' });
    if (typeof v !== 'string') return null;
    if (v.trim()) return v.trim();
  }
}

// A delegation task finished late since 1 Aug 2026 with no reason yet (the
// reason became required at Done later). Kept in step with DELAY_REASON_FROM
// in backend/routes/tasks.js.
const DELAY_REASON_FROM = '2026-08-01';
function taskNeedsDelayReason(t) {
  return t && t.type === 'delegation' && t.status === 'completed' && !t.delay_reason
    && t.completed_on && t.due_date && t.completed_on > t.due_date && t.completed_on >= DELAY_REASON_FROM;
}
async function addDelayReason(id) {
  const t = (allTasksData || []).find(x => String(x.id) === String(id) && x.type === 'delegation');
  const v = await appPromptText('Why was this task completed after its due date?',
    { title: 'Reason for delay', placeholder: 'e.g. Waiting for the client\'s approval on the creatives', okLabel: 'Save' });
  if (typeof v !== 'string') return;
  if (!v.trim()) { showToast('Please enter the reason', 'error'); return; }
  const r = await api(`/api/tasks/${id}/delay-reason`, 'PUT', { reason: v.trim() });
  if (r && r.error) { showToast(r.error, 'error'); return; }
  showToast('✅ Reason saved');
  if (t) t.delay_reason = v.trim();
  const view = _atSaveView(); renderTasksTable(); _atRestoreView(view);
}

async function updateStatus(id, status, from, type) {
  const btn = _doneButtonFromEvent();
  if (!_doneStart(btn)) return;
  try {
  let r = await api(`/api/tasks/${id}/status`,'PUT',{status, type: type || dashType});
  // Past its due date: ask why, then send the same Done again with the reason.
  // Cancel leaves the task as it was.
  if (r && r.error && r.needsDelayReason) {
    const delay_reason = await askDelayReason(r.lateDays);
    if (delay_reason === null) return;
    r = await api(`/api/tasks/${id}/status`,'PUT',{status, type: type || dashType, delay_reason});
  }
  // "Set a due date first" is the one refusal the user can answer immediately.
  // Only the Dashboard carried a Set-due-date button, so from All Tasks this
  // was a dead end that sent them to another page and back. Ask for the date
  // here instead, and finish the completion they already asked for once it is
  // saved. Every other error stays the plain alert.
  if (r.error && r.needsDueDate) {
    openSetDueDate(id, '', { completeAfter: true, from, type });
    return;
  }
  if (r.error) { appAlert(r.error, 'Not allowed'); return; }
  if (r.needsApproval) {
    showToast('✅ Approval request sent to the assigner!');
  } else if (status === 'completed') {
    showToast('✅ Task marked done');
  }
  // The list is reloaded before the next Done click is let through.
  if (from==='dashboard') await loadDashboard(true);
  else { const view = _atSaveView(); await loadAllTasks(); _atRestoreView(view); }
  loadApprovalBadge();
  } finally { _doneEnd(btn); }
}

// Reopen a completed task → back to pending (in case it was marked done by mistake).
// Confirms first so it can't fire on a stray click; the same status endpoint applies
// it (the doer or admin/PC are allowed by the server).
async function reopenTask(id, from, type) {
  if (!await appConfirm('Reopen this task? It will move back to Pending.')) return;
  const r = await api(`/api/tasks/${id}/status`,'PUT',{status:'pending', type: type || dashType});
  if (r.error) { appAlert(r.error, 'Not allowed'); return; }
  showToast('↩ Task reopened — moved to Pending');
  if (from==='dashboard') loadDashboard(true); else loadAllTasks();
  loadApprovalBadge();
}

async function deleteTask(id, type) {
  const effType = type || tasksType;
  // For checklists, also offer "delete entire series" so future-dated copies of
  // the same task don't keep reappearing after the cap clears.
  if (effType === 'checklist') {
    const choice = await _showAppPrompt({
      title: 'Delete checklist task',
      message: 'This task may exist for multiple future dates. What do you want to delete?',
      buttons: [
        { label: 'Cancel',                          className: 'btn btn-outline', value: 'cancel' },
        { label: 'Only this date',                  className: 'btn btn-primary', value: 'one' },
        { label: 'This + all future occurrences',   className: 'btn btn-danger',  value: 'series' }
      ]
    });
    if (choice === 'cancel' || choice === false) return;
    if (choice === 'series') {
      const r = await api(`/api/tasks/${id}/checklist-series`, 'DELETE');
      if (r.error) { appAlert(r.error, 'Error'); return; }
      showToast(`🗑 ${r.deleted} task${r.deleted===1?'':'s'} deleted`);
      loadAllTasks();
      return;
    }
    // fall through to single-row delete
    await api(`/api/tasks/${id}?type=${effType}`, 'DELETE');
    loadAllTasks();
    return;
  }
  if (!await appConfirm('Delete this task?')) return;
  await api(`/api/tasks/${id}?type=${effType}`,'DELETE');
  loadAllTasks();
  if (document.getElementById('delegateByMeModal')?.classList.contains('open')) openDelegateByMeModal();
}

// ══════════════════════════════════════════════════════
// REVISE DATE MODAL
// ══════════════════════════════════════════════════════
function openReviseModal(taskId, taskType) {
  const today = new Date().toISOString().split('T')[0];
  // Min date = tomorrow
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const minDate = tomorrow.toISOString().split('T')[0];
  if (_taskPopReact('revise', [taskId, taskType, minDate])) return;

  document.getElementById('reviseTaskId').value = taskId;
  document.getElementById('reviseTaskType').value = taskType;
  document.getElementById('reviseDate').value = '';
  document.getElementById('reviseDate').min = minDate;
  document.getElementById('reviseReason').value = '';
  document.getElementById('reviseErr').style.display = 'none';
  document.getElementById('reviseDateModal').classList.add('open');
}

async function submitRevise() {
  const taskId   = document.getElementById('reviseTaskId').value;
  const taskType = document.getElementById('reviseTaskType').value;
  const newDate  = document.getElementById('reviseDate').value;
  const reason   = document.getElementById('reviseReason').value.trim();
  const err      = document.getElementById('reviseErr');
  err.style.display = 'none';
  const msg = await taskReviseSend(taskId, taskType, newDate, reason, () => closeModal('reviseDateModal'));
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}

// The revise send, shared by the old modal and the React one: returns the
// error to show, or nothing once it went through (close() has run by then).
async function taskReviseSend(taskId, taskType, newDate, reason, close) {
  if (!newDate) return 'Please select a new date';
  if (!reason)  return 'Please enter a reason for the revision';

  // Send revise request with new date
  const r = await api(`/api/tasks/${taskId}/status`,'PUT',{
    status: 'revised',
    type: taskType,
    newDate,
    reason
  });

  if (r.error) return r.error;

  close();
  if (r.needsApproval) {
    showToast('✅ Revision request sent to the assigner for approval!');
  } else {
    showToast('Task revised with new date!');
  }
  loadDashboard(true);
  loadAllTasks();
  loadApprovalBadge();
}

// Put a task on hold — the client has called the work off, so it can neither
// be marked done (it was never done) nor deleted (the record has to stay).
// The reason is required because the doer's head of department decides the
// request on it alone; there is no date or other detail to judge it by.
//
// The server answers one of two ways: `applied` when the asker IS the approver,
// `needsApproval` otherwise. Anything else is its refusal, shown as it came —
// "already on hold", "a completed task cannot be put on hold", or no approver
// being findable — because each one tells the user something different.
async function holdTask(taskId, taskType) {
  const reason = await appPromptText(
    'Why is this work being stopped? This goes to the head of department who approves it.',
    { title: 'Put this task on hold?', placeholder: 'e.g. Client has stopped this work',
      okLabel: 'Request hold' });
  if (reason === null) return;              // Cancel
  const text = String(reason).trim();
  if (!text) { showToast('Please enter a reason for putting this task on hold', 'error'); return; }
  try {
    const r = await api(`/api/tasks/${taskId}/status`, 'PUT',
      { status: 'hold', type: taskType || 'delegation', reason: text });
    if (r.error) { appAlert(r.error, 'Could not put this on hold'); return; }
    showToast(r.applied ? '⏸ Task put on hold' : '⏸ Hold request sent for approval');
    loadDashboard(true);
    loadAllTasks();
    loadApprovalBadge();
  } catch (e) {
    appAlert('Could not put this on hold: ' + e.message, 'Error');
  }
}

// The task pop-ups are moving to React (frontend/src/pages/TaskPopups.jsx, in
// #taskPopupsRoot); their app.html markup stays as the fallback.
let TASK_POP_REACT = null, _taskPopWanted = null;
function taskPopSetReact(o) { TASK_POP_REACT = o; if (o && _taskPopWanted) { const [k, a] = _taskPopWanted; _taskPopWanted = null; o[k](...a); } }
function _taskPopOn() { const root = document.getElementById('taskPopupsRoot'); return !!(root && root.dataset.react); }
function _taskPopReact(kind, args) {
  if (!_taskPopOn()) return false;
  if (TASK_POP_REACT) TASK_POP_REACT[kind](...args); else { _taskPopWanted = [kind, args]; emkReactMount('taskpopups', document.getElementById('taskPopupsRoot')); }
  return true;
}

// ══════════════════════════════════════════════════════
// EDIT TASK MODAL (Admin only)
// ══════════════════════════════════════════════════════
async function openEditTask(id, type) {
  // Fetch task details + client list
  const [data, clients] = await Promise.all([
    api(`/api/tasks/${id}/detail?type=${type}`),
    api('/api/clients')
  ]);
  if (data.error) { showToast(data.error,'error'); return; }
  const t = data.task;
  // Active clients only, plus the task's own client even if it has since gone
  // inactive, so opening the editor never silently clears it.
  const pickable = sortClientsForPicker((clients || []).filter(c => isActiveClient(c) || String(c.id) === String(t.client_id)));
  if (_taskPopReact('edit', [id, type, t, pickable.map(c => ({ value: String(c.id), label: clientLabel(c) }))])) return;

  document.getElementById('editTId').value = id;
  document.getElementById('editTType').value = type;
  document.getElementById('editTDesc').value = t.description || '';
  document.getElementById('editTDate').value = t.due_date || '';
  document.getElementById('editTRemarks').value = t.remarks || '';
  document.getElementById('editTClient').innerHTML = '<option value="">— No Client —</option>' +
    pickable.map(c => `<option value="${c.id}">${dtEscape(clientLabel(c))}</option>`).join('');
  document.getElementById('editTClient').value = t.client_id ? String(t.client_id) : '';
  document.getElementById('editTaskErr').style.display = 'none';

  // Show/hide priority, approval, and URL for delegation only
  const isDeleg = type === 'delegation';
  document.getElementById('editTPriorityWrap').style.display = isDeleg ? 'block' : 'none';
  document.getElementById('editTApprovalWrap').style.display = isDeleg ? 'block' : 'none';
  // due_time is delegation-only. It arrives as "14:30:00"; a time input wants HH:MM.
  document.getElementById('editTTimeWrap').style.display = isDeleg ? 'block' : 'none';
  document.getElementById('editTTime').value = isDeleg ? String(t.due_time || '').slice(0, 5) : '';
  const urlWrap = document.getElementById('editTUrlWrap');
  if (urlWrap) urlWrap.style.display = isDeleg ? 'block' : 'none';
  if (isDeleg) {
    document.getElementById('editTPriority').value = t.priority || 'low';
    document.getElementById('editTApproval').value = t.approval || 'no';
    const urlEl = document.getElementById('editTUrl');
    if (urlEl) urlEl.value = t.url || '';
  }

  document.getElementById('editTaskModal').classList.add('open');
}

async function saveEditTask() {
  const err = document.getElementById('editTaskErr');
  err.style.display = 'none';
  const urlEl = document.getElementById('editTUrl');
  const msg = await taskEditSend(document.getElementById('editTId').value, document.getElementById('editTType').value, {
    desc: document.getElementById('editTDesc').value,
    date: document.getElementById('editTDate').value,
    remarks: document.getElementById('editTRemarks').value,
    client: document.getElementById('editTClient').value,
    priority: document.getElementById('editTPriority').value,
    approval: document.getElementById('editTApproval').value,
    time: document.getElementById('editTTime').value,
    url: urlEl ? urlEl.value : null,
  }, () => closeModal('editTaskModal'));
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}

// The edit save, shared by the old modal and the React one: f holds the raw
// field values; returns the error to show, or nothing once saved (close() has
// run by then).
async function taskEditSend(id, type, f, close) {
  const desc    = f.desc.trim();
  const date    = f.date;
  const remarks = f.remarks.trim();
  if (!desc) return 'Description required';
  if (!date)  return 'Date required';

  const client_id = f.client || null;
  if (f.needProject && !f.project) return 'Please select a project';
  const body = { desc, date, remarks, type, client_id };
  // The React form always says which project (or none); the old modal has no
  // project field, so it sends none and the server keeps what the task has.
  if (f.project !== undefined) body.project_id = f.project || null;
  if (type === 'delegation') {
    body.priority = f.priority;
    body.approval = f.approval;
    // Sent even when blank — that is how a clock time gets cleared.
    body.dueTime  = f.time;
    body.url = f.url != null ? (f.url.trim() || null) : null;
  }

  const r = await api(`/api/tasks/${id}/edit`,'PUT', body);
  if (r.error) return r.error;

  close();
  showToast('Task updated!');
  loadAllTasks();
  if (document.getElementById('delegateByMeModal')?.classList.contains('open')) openDelegateByMeModal();
}

// ══════════════════════════════════════════════════════
// COMMENTS
// ══════════════════════════════════════════════════════
async function openComments(taskId, taskType) {
  if (_taskPopOn()) { _taskPopReact('comments', [taskId, taskType, await taskCommentsGet(taskId, taskType)]); return; }
  document.getElementById('commentTaskId').value = taskId;
  document.getElementById('commentTaskType').value = taskType;
  document.getElementById('commentInput').value = '';
  await loadComments(taskId, taskType);
  document.getElementById('commentModal').classList.add('open');
}

function taskCommentsGet(taskId, taskType) { return api(`/api/comments/${taskType}/${taskId}`); }

async function loadComments(taskId, taskType) {
  const comments = await taskCommentsGet(taskId, taskType);
  const container = document.getElementById('commentsList');
  if (!comments.length) {
    container.innerHTML = `<div class="comment-empty">No comments yet. Be the first!</div>`;
    return;
  }
  container.innerHTML = comments.map(c => `
    <div class="comment-item">
      <div class="comment-header">
        <span class="comment-author">👤 ${esc(c.userName)}</span>
        <div style="display:flex;align-items:center;gap:8px">
          <span class="comment-time">${new Date(c.created_at).toLocaleString('en-IN')}</span>
          <button class="action-btn delete" style="padding:2px 7px;font-size:10px" onclick="deleteComment(${c.id})">✕</button>
        </div>
      </div>
      <div class="comment-text">${esc(c.comment)}</div>
    </div>`).join('');
  container.scrollTop = container.scrollHeight;
}

let _commentSending = false;
async function addComment() {
  const taskId = document.getElementById('commentTaskId').value;
  const taskType = document.getElementById('commentTaskType').value;
  const comment = document.getElementById('commentInput').value.trim();
  if (!await taskCommentSend(taskId, taskType, comment)) return;
  document.getElementById('commentInput').value = '';
  await loadComments(taskId, taskType);
}

// The comment send and delete, shared by the old modal and the React one;
// both answer true once it went through (the caller then reloads the list).
async function taskCommentSend(taskId, taskType, comment) {
  if (!comment || _commentSending) return false; // Enter + Send, or a double click, posted it twice
  _commentSending = true;
  let r;
  try { r = await api('/api/comments','POST',{taskId, taskType, comment}); }
  finally { _commentSending = false; }
  // Keep the text when the save failed, instead of clearing it as if it had worked.
  if (r && r.error) { showToast(r.error, 'error'); return false; }
  return true;
}

async function taskCommentDelete(id) {
  if (!await appConfirm('Delete this comment?')) return false;
  await api(`/api/comments/${id}`,'DELETE');
  return true;
}

async function deleteComment(id) {
  if (!await taskCommentDelete(id)) return;
  const taskId = document.getElementById('commentTaskId').value;
  const taskType = document.getElementById('commentTaskType').value;
  await loadComments(taskId, taskType);
}

async function bulkDelete(userId) {
  if (!await appConfirm(`Delete all ${tasksType} tasks for this user?`)) return;
  await api(`/api/tasks/user/${userId}?type=${tasksType}`,'DELETE');
  loadAllTasks();
}

async function transferToday(userId) {
  await api(`/api/tasks/user/${userId}/transfer-today?type=${tasksType}`,'PUT');
  loadAllTasks();
  showToast('Tasks moved to today!');
}

// ══════════════════════════════════════════════════════
// DELEGATE MODAL
// ══════════════════════════════════════════════════════

// One card per task. Only the first carries the dDate/dPriority/dDesc ids:
// voice fill writes to those by name, so duplicating them would send a second
// dictation into whichever card the browser happened to return first.
function dTaskRowHtml(first) {
  const id = n => first ? ' id="' + n + '"' : '';
  return `
    <div data-task-row style="border:1.5px solid #e2e8f0;border-radius:10px;padding:12px 14px 0;margin-bottom:12px;background:#fafbfc">
      <div style="display:flex;align-items:center;justify-content:space-between;height:18px">
        <span data-task-label style="font-size:11px;font-weight:700;color:#64748b;letter-spacing:.04em"></span>
        <button type="button" data-task-remove onclick="dRemoveTaskRow(this)" title="Remove this task"
          style="display:none;background:none;border:none;color:#94a3b8;font-size:17px;line-height:1;cursor:pointer;padding:0 4px;border-radius:6px">&times;</button>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Due Date</label>
          <input type="date" data-f="date"${id('dDate')}/>
          <label style="display:flex;align-items:center;gap:6px;margin-top:7px;font-size:12px;color:#475569;font-weight:500;cursor:pointer">
            <input type="checkbox" data-f="doerSets"${id('dDoerSetsDate')} onchange="onDoerSetsDateChange(this)" style="width:auto;margin:0"/>
            Doer-defined due date
          </label>
        </div>
        <div class="form-group">
          <label>Priority</label>
          <select data-f="priority"${id('dPriority')}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="urgent">Urgent</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label>Description</label>
        <textarea data-f="desc"${id('dDesc')} placeholder="Enter task description…"></textarea>
      </div>
    </div>`;
}

function dTaskRows() {
  return Array.from(document.querySelectorAll('#dTaskRows [data-task-row]'));
}

// Numbering and the remove buttons would only be noise on a single card, so
// both follow the current count instead of being baked into the markup.
function dSyncTaskRows() {
  const rows = dTaskRows();
  const many = rows.length > 1;
  rows.forEach((r, i) => {
    r.querySelector('[data-task-label]').textContent = many ? 'TASK ' + (i + 1) : '';
    r.querySelector('[data-task-remove]').style.display = many ? '' : 'none';
  });
}

function dResetTaskRows() {
  document.getElementById('dTaskRows').innerHTML = dTaskRowHtml(true);
  dSyncTaskRows();
}

function dAddTaskRow() {
  document.getElementById('dTaskRows').insertAdjacentHTML('beforeend', dTaskRowHtml(false));
  const row = dTaskRows().pop();
  const today = new Date().toISOString().split('T')[0];
  const d = row.querySelector('[data-f="date"]');
  d.value = today; d.min = today;
  dSyncTaskRows();
  row.querySelector('[data-f="desc"]').focus();
}

// Copies the last card (date, doer-defined tick, priority and description) so
// a run of similar tasks only needs the differing bits edited.
function dDuplicateTaskRow() {
  const src = dTaskRows().pop();
  const val = f => src.querySelector('[data-f="' + f + '"]');
  dAddTaskRow();
  const row = dTaskRows().pop();
  const get = f => row.querySelector('[data-f="' + f + '"]');
  get('doerSets').checked = val('doerSets').checked;
  onDoerSetsDateChange(get('doerSets'));
  if (!val('doerSets').checked) get('date').value = val('date').value;
  get('priority').value = val('priority').value;
  get('desc').value = val('desc').value;
  get('desc').focus();
}

function dRemoveTaskRow(btn) {
  btn.closest('[data-task-row]').remove();
  dSyncTaskRows();
}

async function openDelegate(prefill = {}) {
  if (_taskPopOn()) {
    if (typeof vdResetVoice === 'function') vdResetVoice();
    const today = new Date().toISOString().split('T')[0];
    const [users, clients] = await Promise.all([api('/api/users'), api('/api/clients')]);
    window._delegateUsers = users || [];
    _taskPopReact('delegate', [today,
      (users || []).map(u => ({ value: String(u.id), label: u.name, email: u.email || '' })),
      sortClientsForPicker((clients || []).filter(isActiveClient)).map(c => ({ value: String(c.id), label: clientLabel(c) })),
      prefill && typeof prefill === 'object' ? prefill : {}]);
    return;
  }
  document.getElementById('delegateErr').style.display='none';
  // First, because every field the resets below reach for lives inside task
  // card one, and that card does not exist until this builds it.
  dResetTaskRows();
  // Clears the last dictation and its chips, so a reopened form never shows
  // what the previous task was filled from.
  if (typeof vdResetVoice === 'function') vdResetVoice();
  document.getElementById('dDesc').value='';
  document.getElementById('dUrl').value='';
  document.getElementById('dRemarks').value='';
  document.getElementById('dPriority').value='low';
  document.getElementById('dApproval').value='no';
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('dDate').value=today;
  document.getElementById('dDate').min=today;
  document.getElementById('dDate').disabled=false;
  document.getElementById('dDoerSetsDate').checked=false;
  const [users, clients] = await Promise.all([api('/api/users'), api('/api/clients')]);
  // Cache for email lookup in onDelegateApproverChange()
  window._delegateUsers = users || [];
  const opts = (users || []).map(u=>`<option value="${u.id}" data-email="${dtEscape(u.email||'')}">${esc(u.name)}</option>`).join('');
  document.getElementById('dDoer').innerHTML='<option value="">Select Doer</option>'+opts;
  document.getElementById('dApprover').innerHTML='<option value="">Select Approver</option>'+opts;
  // Client dropdown — pulls from Client Master, active clients only. The
  // clients you handle come first; the rest follow alphabetically.
  const clientOpts = sortClientsForPicker((clients || []).filter(isActiveClient))
    .map(c => `<option value="${c.id}">${dtEscape(clientLabel(c))}</option>`).join('');
  document.getElementById('dClient').innerHTML = '<option value="">— Select Client —</option>' + clientOpts;
  // Hidden by default — only shown when Approval Required = Yes
  document.getElementById('dApproverGroup').style.display = 'none';
  document.getElementById('dApproverEmail').style.display = 'none';
  // Apply caller-supplied pre-fills (used by the Client Master "+ Delegate" shortcut)
  if (prefill && typeof prefill === 'object') {
    if (prefill.clientId) document.getElementById('dClient').value = String(prefill.clientId);
    if (prefill.doerId)   document.getElementById('dDoer').value   = String(prefill.doerId);
  }
  document.getElementById('delegateModal').classList.add('open');
}

// Doer (or assigner/admin) sets the due date on a "doer-defines-date" task.
// `opts` carries where the modal was opened from — the page to refresh, and
// whether a Done click is waiting on this date. Omitting it keeps the original
// Dashboard behaviour, which is what the Dashboard's own button still passes.
let _setDueTaskId = null;
let _setDueCtx = {};
function openSetDueDate(id, existingReason, opts) {
  _setDueTaskId = id;
  _setDueCtx = opts || {};
  const min = new Date().toISOString().split('T')[0];
  if (_taskPopReact('setdue', [id, existingReason || '', _setDueCtx, min])) return;
  document.getElementById('setDueErr').style.display = 'none';
  const inp = document.getElementById('setDueInput');
  inp.value = '';
  inp.min = min;
  // Reopening a task that already carries a reason shows it, so the doer edits
  // what they said last time instead of writing it out again from scratch.
  const box = document.getElementById('setDueNoDate');
  box.checked = !!existingReason;
  document.getElementById('setDueReason').value = existingReason || '';
  onSetDueNoDateChange();
  document.getElementById('setDueDateModal').classList.add('open');
}
// Ticking "no date yet" swaps the date field for the reason field — the two are
// alternatives, and leaving both live invites sending a date AND an excuse.
function onSetDueNoDateChange() {
  const on = document.getElementById('setDueNoDate').checked;
  document.getElementById('setDueInput').disabled = on;
  if (on) document.getElementById('setDueInput').value = '';
  document.getElementById('setDueReasonGroup').style.display = on ? '' : 'none';
}
async function submitSetDueDate() {
  const err = document.getElementById('setDueErr'); err.style.display = 'none';
  const noDate = document.getElementById('setDueNoDate').checked;
  const date   = document.getElementById('setDueInput').value;
  const reason = document.getElementById('setDueReason').value;
  const msg = await taskSetDueSend(_setDueTaskId, _setDueCtx, noDate, date, reason,
    () => { closeModal('setDueDateModal'); _setDueCtx = {}; });
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}
// The due-date save, shared by the old modal and the React one: returns the
// error to show, or nothing once saved (close() has run by then).
async function taskSetDueSend(id, ctx, noDate, date, reason, close) {
  reason = reason.trim();
  if (!noDate && !date)   return 'Please pick a date';
  if (noDate  && !reason) return 'Please write a reason';
  const r = await api(`/api/tasks/${id}/due-date`, 'PUT',
    noDate ? { reason } : { date });
  if (r.error) return r.error;
  close();
  showToast(r.reasonSaved
    ? 'Reason saved — task still needs a due date before it can be marked done'
    : (r.effectiveDate ? `Due date set: ${fmtDate(r.effectiveDate)}` : 'Due date set'));
  // A Done click was blocked on this date, and a real date has now arrived —
  // finish it rather than making them click Done a second time. A reason is
  // not a date, so that branch still leaves the task open, exactly as the
  // server would if the completion were retried.
  if (ctx.completeAfter && !r.reasonSaved) {
    await updateStatus(id, 'completed', ctx.from, ctx.type);
    return;
  }
  if (ctx.from && ctx.from !== 'dashboard') loadAllTasks(); else loadDashboard(true);
}

// When ticked, the doer will pick their own due date — disable the date field here.
// `cb` is the checkbox that fired, so the right card is affected. Voice fill
// calls this with no argument, which still means card one.
function onDoerSetsDateChange(cb) {
  const row = (cb || document.getElementById('dDoerSetsDate')).closest('[data-task-row]');
  const on = row.querySelector('[data-f="doerSets"]').checked;
  const d = row.querySelector('[data-f="date"]');
  d.disabled = on;
  if (on) d.value = '';
  else if (!d.value) d.value = new Date().toISOString().split('T')[0];
}

function onDelegateApprovalChange() {
  const approval = document.getElementById('dApproval').value;
  const group = document.getElementById('dApproverGroup');
  if (approval === 'yes') {
    group.style.display = 'block';
  } else {
    group.style.display = 'none';
    document.getElementById('dApprover').value = '';
    document.getElementById('dApproverEmail').style.display = 'none';
  }
}

function onDelegateApproverChange() {
  const sel = document.getElementById('dApprover');
  const opt = sel.options[sel.selectedIndex];
  const email = opt ? opt.getAttribute('data-email') : '';
  const box = document.getElementById('dApproverEmail');
  const text = document.getElementById('dApproverEmailText');
  if (email) {
    text.textContent = email;
    box.style.display = 'block';
  } else {
    box.style.display = 'none';
  }
}

async function saveDelegate() {
  const err = document.getElementById('delegateErr');
  err.style.display='none';
  const rowEls = dTaskRows();
  const btn = document.getElementById('delegateSubmitBtn');
  const btnLabel = btn ? btn.textContent : '';
  const msg = await taskDelegateSend({
    doer: document.getElementById('dDoer').value,
    approval: document.getElementById('dApproval').value,
    approver: document.getElementById('dApprover').value,
    client: document.getElementById('dClient').value,
    url: document.getElementById('dUrl').value,
    remarks: document.getElementById('dRemarks').value,
  }, rowEls.map(row => ({
    date: row.querySelector('[data-f="date"]').value,
    desc: row.querySelector('[data-f="desc"]').value,
    priority: row.querySelector('[data-f="priority"]').value,
    doerSets: row.querySelector('[data-f="doerSets"]').checked
  })), {
    busy: label => { if (btn) { btn.disabled = label != null; btn.textContent = label != null ? label : btnLabel; } },
    landed: idx => { idx.forEach(i => rowEls[i].remove()); dSyncTaskRows(); },
    close: () => closeModal('delegateModal'),
  });
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}

// The Assign send, shared by the old modal and the React one. f holds the
// shared fields and rows the task cards, all as raw values; ui.busy(label)
// shows the button's progress (null when done), ui.landed(indexes) drops the
// cards that were created when a later one failed, ui.close() closes the
// form. Returns the error to show, or nothing.
async function taskDelegateSend(f, rows, ui) {
  const doer = f.doer;
  const approval = f.approval;
  const remarks = f.remarks.trim();
  const url = f.url.trim() || null;
  const approver = approval === 'yes' ? f.approver : '';
  const client_id = f.client || null;
  const project_id = f.project || null;
  if (!doer) return 'Please select a doer';
  if (!client_id) return 'Please select a client';
  if (f.needProject && !project_id) return 'Please select a project';
  if (approval === 'yes' && !approver) return 'Please select an approver';
  // Every card becomes its own task; the fields above are shared by all of them.
  const tasks = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const t = {
      i,
      date: row.date,
      desc: row.desc.trim(),
      priority: row.priority,
      doerSetsDueDate: row.doerSets
    };
    // Naming a card number only helps when there is more than one to tell apart.
    const which = rows.length > 1 ? ' for task ' + (i + 1) : '';
    if (!t.doerSetsDueDate && !t.date) return 'Please select a date' + which;
    if (!t.desc) return 'Description is required' + which;
    tasks.push(t);
  }
  // Lock the button for the round-trip. Without this a second tap on a slow
  // connection created a second identical task, and the doer then saw the same
  // task again after finishing the first one.
  let failed = null;
  try {
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      ui.busy(tasks.length > 1 ? `Assigning ${i + 1}/${tasks.length}…` : 'Assigning…');
      const r = await api('/api/tasks','POST',{type:'delegation',desc:t.desc,assignedTo:doer,date:t.date,priority:t.priority,approval,approver,remarks,client_id,project_id,url,doerSetsDueDate:t.doerSetsDueDate,quietEmail:tasks.length>1});
      if (r.error) { failed = r.error; break; }
      t.res = r;
    }
  } finally {
    ui.busy(null);
  }
  const done = tasks.filter(t => t.res);
  // Several tasks in one go were created quietly: one summary email per doer.
  if (tasks.length > 1) { const ids = done.map(t => t.res && t.res.id).filter(Boolean); if (ids.length) api('/api/tasks/notify-batch', 'POST', { ids }).catch(() => {}); }
  if (failed) {
    // Clear away the cards that did land. Pressing Assign again with them still
    // on screen would create those tasks a second time.
    ui.landed(done.map(t => t.i));
    if (done.length) loadDashboard(true);
    return done.length
      ? `${done.length} of ${tasks.length} created — the next one failed: ${failed}`
      : failed;
  }
  ui.close();
  if (tasks.length > 1) {
    showToast(`${tasks.length} tasks delegated!`);
  } else {
    const r = tasks[0].res;
    if (r.duplicate) showToast('That task was already created a moment ago — not duplicated.');
    else if (tasks[0].doerSetsDueDate) showToast('Task delegated! Doer will set their due date.');
    else if (r.adjusted) showToast(`Task delegated! 📅 Moved to ${r.effectiveDate} (holiday/week-off)`);
    else showToast('Task delegated successfully!');
  }
  loadDashboard(true);
}

// ══════════════════════════════════════════════════════
// CHECKLIST MODAL - Recurring
// ══════════════════════════════════════════════════════
async function openChecklist() {
  if (_taskPopOn()) {
    const today = new Date().toISOString().split('T')[0];
    const [users, clients] = await Promise.all([api('/api/users'), api('/api/clients')]);
    _taskPopReact('checklist', [today, users.map(u => ({ value: String(u.id), label: u.name })),
      sortClientsForPicker((clients || []).filter(isActiveClient)).map(c => ({ value: String(c.id), label: clientLabel(c) }))]);
    return;
  }
  document.getElementById('checklistErr').style.display='none';
  document.getElementById('checklistSuccess').style.display='none';
  document.getElementById('cDesc').value='';
  document.getElementById('cRemarks').value='';
  document.getElementById('cFrequency').value='daily';
  document.getElementById('cPreview').style.display='none';
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('cDate').value=today;
  document.getElementById('cDate').min=today;
  document.getElementById('cEndDate').value='';
  document.getElementById('cEndDate').min=today;
  const [users, clients] = await Promise.all([api('/api/users'), api('/api/clients')]);
  document.getElementById('cDoer').innerHTML='<option value="">Select Employee</option>'+
    users.map(u=>`<option value="${u.id}">${esc(u.name)}</option>`).join('');
  document.getElementById('cClient').innerHTML='<option value="">Select Client</option>'+
    sortClientsForPicker((clients || []).filter(isActiveClient)).map(c=>`<option value="${c.id}">${dtEscape(clientLabel(c))}</option>`).join('');

  ['cFrequency','cDate','cEndDate','cDesc'].forEach(id=>{
    document.getElementById(id).onchange = updateChecklistPreview;
    document.getElementById(id).oninput = updateChecklistPreview;
  });

  document.getElementById('checklistModal').classList.add('open');
}

function updateChecklistPreview() {
  const freq = document.getElementById('cFrequency').value;
  const date = document.getElementById('cDate').value;
  const text = taskChecklistPreview(freq, date, document.getElementById('cEndDate').value, document.getElementById('cDesc').value);
  if (!text) { document.getElementById('cPreview').style.display='none'; return; }
  document.getElementById('cPreviewText').textContent = text;
  document.getElementById('cPreview').style.display='block';
}

// The preview line, shared by the old modal and the React one ('' = no preview).
function taskChecklistPreview(freq, date, customEnd, desc) {
  customEnd = customEnd || '';
  desc = desc.trim();
  if (!date || !desc) return '';

  const counts = {daily:365, weekly:52, alternative_week:26, monthly:12, quarterly:4, yearly:1};
  const labels = {daily:'Daily', weekly:'Weekly', alternative_week:'Alternative Week', monthly:'Monthly', quarterly:'Quarterly', yearly:'Yearly'};
  const count = counts[freq];
  const naturalEnd = getEndDate(date, freq, count);
  const effectiveEnd = (customEnd && customEnd < naturalEnd) ? customEnd : naturalEnd;
  // Real count = how many dates the generator would actually emit with the custom cap.
  const realCount = generateDates(date, freq, '', '', customEnd || '').length;

  return `"${desc}" — ${realCount} task${realCount===1?'':'s'} will be created from ${date} to ${effectiveEnd} (${labels[freq]})`;
}

function getEndDate(startDate, freq, count) {
  const d = new Date(startDate);
  const intervals = {daily:1, weekly:7, alternative_week:14, monthly:30, quarterly:90, yearly:365};
  d.setDate(d.getDate() + (intervals[freq] * (count-1)));
  return d.toISOString().split('T')[0];
}

function generateDates(startDate, freq, weekOffStr, extraOffStr, endDate) {
  const dates = [];
  const d = new Date(startDate+'T00:00:00');
  const endCap = endDate ? new Date(endDate+'T00:00:00') : null;
  const counts = {daily:365, weekly:52, alternative_week:26, monthly:12, quarterly:4, yearly:1};
  const count = counts[freq];
  const weekOff = (weekOffStr||'').split(',').map(s=>parseInt(s.trim())).filter(n=>!isNaN(n));
  let extraOff = [];
  try { extraOff = extraOffStr ? JSON.parse(extraOffStr) : []; } catch(e) {}

  // Helper: get occurrence number of a weekday in its month (1=1st, 2=2nd...)
  function getNthWeekday(date) {
    const day = date.getDate();
    return Math.ceil(day / 7);
  }

  function isExtraOff(date) {
    const dayOfWeek = date.getDay();
    const nth = getNthWeekday(date);
    return extraOff.some(e => e.day === dayOfWeek && e.weeks.includes(nth));
  }

  let added = 0;
  let safety = count * 14;
  while (added < count && safety-- > 0) {
    if (endCap && d > endCap) break; // stop generating past the end date
    const day = d.getDay();
    if (freq === 'daily') {
      if (weekOff.includes(day) || isExtraOff(d)) {
        d.setDate(d.getDate() + 1);
        continue;
      }
    }
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth()+1).padStart(2,'0');
    const dd = String(d.getDate()).padStart(2,'0');
    dates.push(`${yyyy}-${mm}-${dd}`);
    added++;
    if (freq==='daily')            d.setDate(d.getDate()+1);
    else if (freq==='weekly')      d.setDate(d.getDate()+7);
    else if (freq==='alternative_week') d.setDate(d.getDate()+14);
    else if (freq==='monthly')     d.setMonth(d.getMonth()+1);
    else if (freq==='quarterly')   d.setMonth(d.getMonth()+3);
    else if (freq==='yearly')      d.setFullYear(d.getFullYear()+1);
  }
  return dates;
}

async function saveChecklist() {
  const err = document.getElementById('checklistErr');
  const suc = document.getElementById('checklistSuccess');
  err.style.display='none'; suc.style.display='none';
  const btn = document.getElementById('cGenerateBtn');
  const msg = await taskChecklistSend({
    doer: document.getElementById('cDoer').value,
    date: document.getElementById('cDate').value,
    endDate: document.getElementById('cEndDate').value,
    desc: document.getElementById('cDesc').value,
    remarks: document.getElementById('cRemarks').value,
    freq: document.getElementById('cFrequency').value,
    client: document.getElementById('cClient').value,
  }, on => { btn.disabled = on; btn.textContent = on ? 'Generating…' : 'Generate Tasks'; },
     text => { suc.textContent = text; suc.style.display='block'; },
     () => closeModal('checklistModal'));
  if (msg) { err.textContent = msg; err.style.display='block'; }
}

// The Generate send, shared by the old modal and the React one: f holds the
// raw field values; busy(on) flips the button, done(text) shows the success
// line just before close(). Returns the error to show, or nothing.
async function taskChecklistSend(f, busy, done, close) {
  const doer    = f.doer;
  const date    = f.date;
  const endDate = f.endDate || '';
  const desc    = f.desc.trim();
  const remarks = f.remarks.trim();
  const freq    = f.freq;
  const clientVal = f.client;
  const project_id = f.project || null;

  if (!doer) return 'Please select an employee';
  if (!clientVal) return 'Please select a client';
  if (f.needProject && !project_id) return 'Please select a project';
  if (!date) return 'Please select a start date';
  if (!desc) return 'Task name is required';
  if (endDate && endDate < date) return 'End date must be on or after start date';

  busy(true);

  // No per-user week_off — holiday filtering happens server-side via /api/holidays
  const dates = generateDates(date, freq, '', '', endDate);
  if (!dates.length) {
    busy(false);
    return 'No dates would be generated between Start and End. Pick a wider range.';
  }
  const client_id = clientVal;

  const result = await api('/api/tasks/bulk-checklist','POST',{
    desc, assignedTo: doer, priority: 'low', remarks, dates, client_id, project_id
  });

  busy(false);

  if (result.error) return result.error;

  const skippedNote = result.skipped ? ` (${result.skipped} holiday date${result.skipped===1?'':'s'} skipped)` : '';
  done(`✅ ${result.count || dates.length} tasks generated!${skippedNote}`);
  close();
  loadDashboard(true);
}

// ══════════════════════════════════════════════════════
// HOLIDAYS — server-backed; admin manages
// ══════════════════════════════════════════════════════
async function openHoliday() {
  const today = new Date().toISOString().split('T')[0];
  if (_taskPopOn()) { await refreshHolidays(); _taskPopReact('holiday', [today, holidays.slice()]); return; }
  document.getElementById('hDate').value='';
  document.getElementById('hDate').min=today;
  document.getElementById('hName').value='';
  document.getElementById('holidayErr').style.display = 'none';
  document.getElementById('holidayBulkFile').value = '';
  await refreshHolidays();
  document.getElementById('holidayModal').classList.add('open');
}

async function refreshHolidays() {
  try {
    const data = await api('/api/holidays');
    holidays = Array.isArray(data) ? data : [];
  } catch(e) { holidays = []; }
  renderHolidayList();
}

async function addHoliday() {
  const err = document.getElementById('holidayErr');
  err.style.display = 'none';
  const msg = await taskHolidayAddSend(document.getElementById('hDate').value, document.getElementById('hName').value, () => {
    document.getElementById('hDate').value='';
    document.getElementById('hName').value='';
  });
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}

// The holiday add and the CSV upload, shared by the old modal and the React
// one: each returns the error to show, or nothing once saved. cleared() empties
// the form before the list is re-read (the React list follows taskHolidayWatch).
async function taskHolidayAddSend(date, name, cleared) {
  name = name.trim();
  if (!date||!name) return 'Date and name required!';

  const r = await api('/api/holidays','POST',{ date, name });
  if (r.error) return r.error;

  cleared();
  await refreshHolidays();

  const parts = [];
  if (r.deletedChecklist) parts.push(`${r.deletedChecklist} checklist task(s) removed`);
  if (r.pushedDelegation) parts.push(`${r.pushedDelegation} delegation task(s) pushed forward`);
  const detail = parts.length ? ' — ' + parts.join(', ') : '';
  showToast(`✅ Holiday added${detail}`);
}

async function deleteHoliday(id) {
  if (!await appConfirm('Remove this holiday?')) return;
  const r = await api('/api/holidays/'+id, 'DELETE');
  if (r.error) { showToast(r.error, 'error'); return; }
  await refreshHolidays();
  showToast('🗑 Holiday removed');
}

let _holidayWatch = null;
function taskHolidayWatch(fn) { _holidayWatch = fn; }

function renderHolidayList() {
  if (_holidayWatch) _holidayWatch(holidays.slice());
  const container = document.getElementById('holidayList');
  if (!holidays.length) { container.innerHTML='<div class="empty" style="padding:16px">No holidays added yet</div>'; return; }
  container.innerHTML = holidays.map(h => `
    <div class="holiday-item">
      <span><strong>${formatDate(h.holiday_date || h.date)}</strong> — ${dtEscape(h.name)}</span>
      <button class="action-btn delete" onclick="deleteHoliday(${h.id})">Remove</button>
    </div>`).join('');
}

function downloadHolidaySample() {
  const csv = `date,name\n2026-08-15,Independence Day\n2026-10-02,Gandhi Jayanti\n2026-11-09,Diwali\n2026-12-25,Christmas`;
  downloadFile(csv, 'holidays_sample.csv');
}

async function uploadHolidayBulk() {
  const err = document.getElementById('holidayErr');
  err.style.display = 'none';
  const msg = await taskHolidayBulkSend(document.getElementById('holidayBulkFile').files[0],
    () => { document.getElementById('holidayBulkFile').value = ''; });
  if (msg) { err.textContent = msg; err.style.display = 'block'; }
}

async function taskHolidayBulkSend(file, cleared) {
  if (!file) return 'Please select a CSV file';

  const text = await file.text();
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return 'CSV is empty';

  // Skip header if present (starts with "date" or contains "date,name")
  const firstLow = lines[0].toLowerCase();
  if (firstLow.startsWith('date,') || firstLow === 'date,name') lines.shift();

  const list = [];
  const errors = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(',').map(s => s.trim());
    if (parts.length < 2) { errors.push(`Line ${i+1}: missing name`); continue; }
    let date = parts[0];
    const name = parts.slice(1).join(',').trim();
    // Accept DD-MM-YYYY → convert to YYYY-MM-DD
    if (/^\d{2}-\d{2}-\d{4}$/.test(date)) date = date.split('-').reverse().join('-');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { errors.push(`Line ${i+1}: invalid date "${parts[0]}"`); continue; }
    if (!name) { errors.push(`Line ${i+1}: empty name`); continue; }
    list.push({ date, name });
  }
  if (!list.length) return 'No valid rows. ' + (errors[0] || '');

  const r = await api('/api/holidays/bulk', 'POST', { holidays: list });
  if (r.error) return r.error;

  cleared();
  await refreshHolidays();
  const parts = [`✅ ${r.added} holiday(s) added`];
  if (r.skipped) parts.push(`${r.skipped} skipped`);
  if (r.cascadeDeleted) parts.push(`${r.cascadeDeleted} checklist removed`);
  if (r.cascadePushed) parts.push(`${r.cascadePushed} delegation pushed`);
  showToast(parts.join(' · '));
}

function formatDate(d) {
  const dt = new Date(d+'T00:00:00');
  return dt.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'});
}

// ══════════════════════════════════════════════════════
// BULK UPLOAD
// ══════════════════════════════════════════════════════
function downloadSample() {
  // status is optional: "done" creates the task already marked done.
  // project: the client's project by name (Client Master → Projects); required
  // for a client that has projects.
  const csv = `doer_email,approver_email,due_date,priority,approval,description,remarks,client_name,project,status\npriyanka@test.com,aman@test.com,2026-04-01,high,yes,Complete sales report,Follow up needed,Ambraee,ERP,\npooja@test.com,aman@test.com,2026-04-02,medium,no,Prepare presentation,,Sohan Health Care,Google Sheets,done`;
  downloadFile(csv,'delegation_sample.csv');
}

function downloadSampleC() {
  const csv = [
    'user_email,frequency,start_date,description,remarks,client_name,project',
    'priyanka@test.com,daily,2026-04-01,Review attendance sheet,,Ambraee,ERP',
    'pooja@test.com,weekly,2026-04-01,Send weekly report,,Ambraee,ERP',
    'rahul@test.com,monthly,2026-04-01,Submit monthly expense report,April month,Sohan Health Care,Google Sheets',
    'neha@test.com,yearly,2026-04-01,Annual performance self-review,,Sohan Health Care,Google Sheets',
    'amit@test.com,alternative_week,2026-04-01,Bi-weekly team sync notes,,Ambraee,ERP',
    'sneha@test.com,quarterly,2026-04-01,Quarterly audit checklist,Q2 2026,Sohan Health Care,Google Sheets',
  ].join('\n');
  downloadFile(csv,'checklist_bulk_sample.csv');
}

function downloadFile(content, filename) {
  const a = document.createElement('a');
  a.href = 'data:text/csv;charset=utf-8,'+encodeURIComponent(content);
  a.download = filename;
  a.click();
}

// A real CSV reader: a quoted field may hold commas, line breaks and "" for a
// quote, which is exactly what a spreadsheet writes for a description with a
// comma in it. Splitting each line on ',' cut such a description into pieces
// and turned every piece into a task of its own.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.map(r => r.map(s => s.trim())).filter(r => r.some(Boolean));
}

// YYYY-MM-DD as the sample file has it, or month-first M/D/YYYY or M/D/YY as a
// spreadsheet exports it. Anything else is refused rather than guessed: the
// server stores a date it cannot read as 0000-00-00.
function csvDate(s) {
  let m = (s || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/), y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = (s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/))) {
    [, mo, d, y] = m;
    if (y.length === 2) y = '20' + y;
  } else return null;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(iso + 'T00:00:00Z');
  return !isNaN(dt) && dt.toISOString().slice(0, 10) === iso ? iso : null;
}

function uploadCSV() {
  const btn = document.querySelector('[onclick="uploadCSV()"]');
  const btnText = btn ? btn.innerHTML : '';
  return taskDelegateCsvSend(document.getElementById('bulkFile').files[0],
    text => { if (btn) { btn.disabled = text != null; btn.innerHTML = text != null ? text : btnText; } },
    () => closeModal('delegateModal'));
}

// The delegation CSV upload, shared by the old modal and the React one.
// busy(text) shows the upload button's progress (null when done).
async function taskDelegateCsvSend(file, busy, close) {
  if (!file) { showToast('Please select a CSV file','error'); return; }
  const rows = parseCsv(await file.text());
  if (rows.length < 2) { showToast('CSV is empty','error'); return; }
  // Columns are found by header name, so a sheet may leave optional columns
  // out or put them in any order. They used to be read by position, which on a
  // five-column sheet turned the client name into the task description.
  const head = rows[0].map(h => h.toLowerCase().replace(/\s+/g, '_'));
  const missing = ['doer_email', 'due_date', 'description'].filter(n => !head.includes(n));
  if (missing.length) {
    appAlert(`The CSV header has no ${missing.join(', ')} column. Download the sample to see the column names.`, 'Cannot read this CSV');
    return;
  }
  const get = (r, name) => { const i = head.indexOf(name); return i < 0 ? '' : (r[i] || ''); };
  // Rows are sent one by one, so a big sheet takes a while. Show progress on
  // the button and ignore further clicks until it finishes — a second click
  // used to start the whole upload again and create every task twice.
  if (_csvUploading) return;
  _csvUploading = true;
  _csvCancel = false;
  // Every task this upload made (not duplicates of tasks already there), so a cancel
  // can take back exactly these.
  const madeIds = [];
  const progress = (done, total) => busy(`⏳ Uploading ${done} / ${total}…`);
  progress(0, rows.length - 1);
  try {
  const [allUsers, allClients] = await Promise.all([api('/api/users'), api('/api/clients')]);
  // Spaces are ignored when matching a client, so "E-Marketing (Operation)"
  // still finds "E-Marketing(Operation)" instead of dropping the row.
  const clientKey = s => (s || '').toLowerCase().replace(/\s+/g, '');
  // By registered name or brand name — the pickers and Client Master show the brand
  // name, so that is what a sheet usually carries. A registered name wins a clash.
  const clientByName = {};
  (allClients || []).forEach(c => { if (c.brand_name && !clientByName[clientKey(c.brand_name)]) clientByName[clientKey(c.brand_name)] = c.id; });
  (allClients || []).forEach(c => { clientByName[clientKey(c.name)] = c.id; });
  // Each client's active projects, fetched once per client the sheet names.
  const projectsOf = {};
  // With the doer: [] when their department needs no project (⚙️ Project Rules).
  const clientProjects = async (cid, doerId) => {
    const k = cid + '|' + (doerId || '');
    if (!projectsOf[k]) { const r = await api(`/api/clients/${cid}/projects${doerId ? '?doer=' + doerId : ''}`); projectsOf[k] = Array.isArray(r) ? r : []; }
    return projectsOf[k];
  };
  const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
  // A row that cannot be read is left out and reported, never saved half-right.
  const problems = [];
  let count = 0, doneCount = 0; const createdIds = [];
  let stoppedAt = 0;
  for (let n = 1; n < rows.length; n++) {
    // Cancel (taskCsvCancel) stops before the next row; a row already sent finishes.
    if (_csvCancel) { stoppedAt = n + 1; break; }
    progress(n, rows.length - 1);
    const r = rows[n];
    const email = get(r, 'doer_email').toLowerCase();
    const description = get(r, 'description');
    const rawDate = get(r, 'due_date');
    const date = csvDate(rawDate);
    const priority = get(r, 'priority').toLowerCase() || 'low';
    const clientName = get(r, 'client_name');
    const client_id = clientName ? clientByName[clientKey(clientName)] : null;
    const doer = (allUsers || []).find(u => (u.email || '').toLowerCase() === email);
    // Optional status column: done / completed marks the new task done at once.
    const rawStatus = get(r, 'status').toLowerCase();
    const markDone = ['done', 'completed', 'complete'].includes(rawStatus);
    const why = !email ? 'no doer_email'
      : (rawStatus && !markDone && rawStatus !== 'pending') ? `status "${rawStatus}" should be done or pending (or left empty)`
      : !doer ? `no user with the email ${email}`
      : !description ? 'no description'
      : !date ? `due date "${rawDate}" is not a date — use YYYY-MM-DD or MM/DD/YYYY`
      : !PRIORITIES.includes(priority) ? `priority "${priority}" should be low, medium, high or urgent`
      : (clientName && !client_id) ? `no client named "${clientName}"`
      : '';
    // Row numbers as the spreadsheet shows them: the header is row 1.
    if (why) { problems.push(`Row ${n + 1}: ${why}`); continue; }
    // project: matched by name (spaces and case ignored) among the client's projects.
    const projectName = get(r, 'project');
    let project_id = null;
    if (client_id) {
      // A named project is looked up among all of the client's; whether one is
      // required follows the doer's department (⚙️ Project Rules).
      const plist = await clientProjects(client_id);
      if (projectName) {
        const hit = plist.find(p => clientKey(p.name) === clientKey(projectName));
        if (!hit) { problems.push(`Row ${n + 1}: no project named "${projectName}" for client "${clientName}"`); continue; }
        project_id = hit.id;
      } else if ((await clientProjects(client_id, doer.id)).length) {
        problems.push(`Row ${n + 1}: client "${clientName}" needs a project (${plist.map(p => p.name).join(', ')})`);
        continue;
      }
    } else if (projectName) { problems.push(`Row ${n + 1}: a project needs a client_name`); continue; }
    const res = await api('/api/tasks', 'POST', {
      type: 'delegation', desc: description, assignedTo: doer.id,
      approverEmail: get(r, 'approver_email'), date, priority,
      approval: get(r, 'approval').toLowerCase() === 'yes' ? 'yes' : 'no',
      remarks: get(r, 'remarks'), client_id, project_id, quietEmail: true,
      // A done row is a record of finished work: the server creates it completed on
      // its own date, which stays as the sheet has it (no holiday move, no late mark).
      bulkDone: markDone
    });
    if (res && res.error) { problems.push(`Row ${n + 1}: ${res.error}`); continue; }
    count++;
    if (res && res.id && !res.duplicate) madeIds.push(res.id);
    if (markDone && res && res.completed) { doneCount++; continue; }
    // A done row that repeats an earlier row of this sheet: that task is already
    // done on its date, so closing it again would restamp it today as late.
    if (markDone && res && res.duplicate) continue;
    if (res && res.id && !res.duplicate) createdIds.push(res.id);
    if (markDone) {
      // A holiday/week-off skip creates nothing, so there is no row to close.
      if (!res || !res.id) { problems.push(`Row ${n + 1}: created but not marked done${res && res.skipped ? ' (date is a holiday or week-off, so no task was made)' : ''}`); continue; }
      // A row already done past its due date needs a delay reason: its remarks, or a plain label.
      const st = await api(`/api/tasks/${res.id}/status`, 'PUT', { status: 'completed', type: 'delegation',
        delay_reason: get(r, 'remarks') || 'Marked done on bulk upload' });
      if (st && st.error) problems.push(`Row ${n + 1}: created but not marked done — ${st.error}`);
      else doneCount++;
    }
  }
  // Cancelled: offer to take back what this upload made so far.
  if (stoppedAt) {
    busy(null);
    const keep = !madeIds.length || !(await appConfirm(
      `The upload was stopped after ${stoppedAt - 2} of ${rows.length - 1} rows. ${madeIds.length} task${madeIds.length === 1 ? ' was' : 's were'} already created by it.\n\nDelete ${madeIds.length === 1 ? 'it' : 'them'}?`,
      'Upload cancelled'));
    if (!keep) {
      busy(`🗑 Deleting ${madeIds.length}…`);
      let deleted = 0; const failed = [];
      for (const id of madeIds) {
        const d = await api(`/api/tasks/${id}?type=delegation`, 'DELETE');
        if (d && d.success) deleted++; else failed.push((d && d.error) || 'could not delete');
      }
      loadDashboard(true);
      if (failed.length) appAlert(`${deleted} of ${madeIds.length} deleted. ${failed.length} could not be: ${[...new Set(failed)].join('; ')}`, 'Upload cancelled');
      else showToast(`Upload cancelled · ${deleted} task${deleted === 1 ? '' : 's'} deleted`);
      return;
    }
    showToast(`Upload cancelled · ${count} task${count === 1 ? '' : 's'} kept`);
  }
  // One summary email per doer instead of one per row (open tasks only).
  if (createdIds.length) api('/api/tasks/notify-batch', 'POST', { ids: createdIds }).catch(() => {});
  if (count) { close(); loadDashboard(true); }
  if (stoppedAt) return;
  if (problems.length) {
    appAlert(`${count} task${count === 1 ? '' : 's'} created${doneCount ? ` (${doneCount} marked done)` : ''}. ${problems.length} row${problems.length === 1 ? ' was' : 's were'} not:\n\n${problems.join('\n')}`, 'Bulk upload');
  } else {
    showToast(`✅ ${count} tasks uploaded${doneCount ? ` · ${doneCount} marked done` : ''}!`);
  }
  } finally {
    _csvUploading = false;
    busy(null);
  }
}
let _csvUploading = false, _csvCancel = false;
// The upload pop-up's ✕ Cancel: stop the delegation CSV upload before its next row.
function taskCsvCancel() { if (_csvUploading) _csvCancel = true; }

function uploadCSVC() {
  return taskChecklistCsvSend(document.getElementById('bulkFileC').files[0], () => closeModal('checklistModal'));
}

// The checklist CSV upload, shared by the old modal and the React one.
async function taskChecklistCsvSend(file, close) {
  if (!file) { showToast('Please select a CSV file','error'); return; }
  const text = await file.text();
  const lines = text.trim().split('\n');
  if (lines.length < 2) { showToast('CSV is empty','error'); return; }

  // Detect format: new (frequency) vs old (due_date)
  const header = lines[0].toLowerCase().replace(/\s/g,'');
  const isNewFormat = header.includes('frequency') || header.includes('start_date');

  const dataLines = lines.slice(1);
  const [allUsers, allClients] = await Promise.all([api('/api/users'), api('/api/clients')]);
  // By registered name or brand name (what the app shows); a registered name wins a clash.
  const clientByName = {};
  (allClients || []).forEach(c => { const b = String(c.brand_name || '').toLowerCase().trim(); if (b && !clientByName[b]) clientByName[b] = c.id; });
  (allClients || []).forEach(c => { clientByName[c.name.toLowerCase().trim()] = c.id; });
  // Each client's active projects, fetched once per client the sheet names.
  const projectsOf = {};
  // With the doer: [] when their department needs no project (⚙️ Project Rules).
  const clientProjects = async (cid, doerId) => {
    const k = cid + '|' + (doerId || '');
    if (!projectsOf[k]) { const r = await api(`/api/clients/${cid}/projects${doerId ? '?doer=' + doerId : ''}`); projectsOf[k] = Array.isArray(r) ? r : []; }
    return projectsOf[k];
  };
  const nameKey = s => (s || '').toLowerCase().replace(/\s+/g, '');
  const projectProblems = [];

  let totalTasks = 0, skipped = 0;
  const validFreqs = ['daily','weekly','alternative_week','monthly','quarterly','yearly'];

  showToast('⏳ Generating tasks, please wait…');

  for (let li = 0; li < dataLines.length; li++) {
    const line = dataLines[li];
    if (!line.trim()) continue;

    let user_email, frequency, start_date, description, remarks, client_name, client_id, project, project_id = null;

    if (isNewFormat) {
      // New format: user_email, frequency, start_date, description, remarks, client_name, project
      [user_email, frequency, start_date, description, remarks, client_name, project] = line.split(',').map(s => s.trim());
      if (!user_email || !description || !frequency || !start_date || !client_name) { skipped++; continue; }
      frequency = frequency.toLowerCase();
      if (!validFreqs.includes(frequency)) { skipped++; continue; }
      client_id = clientByName[client_name.toLowerCase()];
      if (!client_id) { skipped++; continue; }
      // project: by name among the client's projects; required when it has some
      // and the doer's department needs one (⚙️ Project Rules).
      const plist = await clientProjects(client_id);
      const doerUser = allUsers.find(u => u.email === user_email);
      if (project) {
        const hit = plist.find(p => nameKey(p.name) === nameKey(project));
        if (!hit) { skipped++; projectProblems.push(`Row ${li + 2}: no project named "${project}" for client "${client_name}"`); continue; }
        project_id = hit.id;
      } else if ((await clientProjects(client_id, doerUser && doerUser.id)).length) {
        skipped++; projectProblems.push(`Row ${li + 2}: client "${client_name}" needs a project (${plist.map(p => p.name).join(', ')})`); continue;
      }
    } else {
      // Old format fallback: user_email, due_date, priority, description, remarks
      let due_date, priority;
      [user_email, due_date, priority, description, remarks] = line.split(',').map(s => s.trim());
      if (!user_email || !description) { skipped++; continue; }
      const user = allUsers.find(u => u.email === user_email);
      if (!user) { skipped++; continue; }
      await api('/api/tasks','POST',{type:'checklist',desc:description,assignedTo:user.id,date:due_date,priority,remarks});
      totalTasks++;
      continue;
    }

    const user = allUsers.find(u => u.email === user_email);
    if (!user) { skipped++; continue; }

    const weekOff  = user.week_off  || '';
    const extraOff = user.extra_off || '';
    const dates    = generateDates(start_date, frequency, weekOff, extraOff);

    if (!dates.length) { skipped++; continue; }

    const result = await api('/api/tasks/bulk-checklist','POST',{
      desc: description,
      assignedTo: user.id,
      priority: 'low',
      remarks: remarks || '',
      dates,
      client_id,
      project_id
    });

    if (!result.error) totalTasks += dates.length;
    else skipped++;
  }

  showToast(`✅ ${totalTasks} tasks generated!${skipped ? ` (${skipped} rows skipped)` : ''}`);
  if (projectProblems.length) appAlert(`These rows were skipped for their project:\n\n${projectProblems.join('\n')}`, 'Checklist upload');
  close();
  loadDashboard(true);
}
