// ══════════════════════════════════════════════════════
// 💰 SALARY CALCULATOR — a month's pay worked out from a person's approved
// leave, work-from-home and extra-working records (backend/routes/salary.js).
// Only SALARY_VIEWER_IDS reach it; the server checks that on every request, so
// the hidden sidebar entry is a convenience and not the rule.
//
// The monthly salary is typed in here and sent with the request. It is not
// stored anywhere, because the database has no salary column for employees and
// adding one would leave everybody's pay at rest behind whatever the next
// permission change does.
// ══════════════════════════════════════════════════════

let SAL_EMPLOYEES = null;        // loaded once, on the first open
let SAL_LAST = null;             // the last result, for Copy
// Where salRender() writes to. Team Salary always renders into #salResult;
// My Salary's accordion points this at whichever month row is open, so
// Copy/Request/Download (which all end up calling salRender() again) land
// back in the right place without needing to know which flow called them.
let SAL_RENDER_TARGET = 'salResult';
// Download used to be one click for anyone who could reach this page at all.
// Since 2026-12-14 that still holds for an admin, but everyone else has to
// ask Simran Gurnani first (Approvals → Salary Slip) — 'none' | 'pending' |
// 'approved' | 'rejected', per the employee+month on screen right now.
let SAL_SLIP_STATUS = 'none';

// Monthly salary used to be typed in free-hand here, matching nothing. Since
// 2026-12-14 it is read straight from the Payroll Register's own Bulk-fill
// Basic Salary and can only be changed there — both #salAmount and
// #salAmountMine are now readonly. That figure itself moved off browser-only
// localStorage onto the server on 2026-12-16 (one row per person,
// /api/salary/basic-salaries) — a value typed on one device was invisible
// everywhere else until then, including to an admin using "View as" to check
// it. payroll.js's prLoadSalaries() stays a plain, synchronous function
// reading a small cache, so this line is unchanged; loadSalaryPage() below
// is what fills that cache now, since this page can open without the
// Payroll Register ever having been opened first. typeof-guarded the same
// as before — defending against load order costs nothing.
function salBasicSalaryFor(empId) {
  try { return (typeof prLoadSalaries === 'function') ? Number(prLoadSalaries()[empId] || 0) : 0; }
  catch { return 0; }
}

const salEsc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// ₹ with two decimals, Indian digit grouping. Always two decimals: a payroll
// figure that reads "26,666.7" invites a typo when it is copied out by hand.
const salRs = n => '₹' + Number(n || 0).toLocaleString('en-IN',
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// "2026-11-29" -> "29 Nov". Built from the string, never through new Date():
// parsing a bare date in the browser's zone can move it by a day.
const SAL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function salDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return String(iso || '');
  return `${Number(m[3])} ${SAL_MONTHS[Number(m[2]) - 1] || m[2]}`;
}
function salMonthName(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!m) return String(ym || '');
  return `${SAL_MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}`;
}

// My Salary / Team Salary — same split Leave Tracker already has (My Leaves /
// Team Leaves). "My Salary" drops the Employee field and the month picker
// entirely (there is nothing to choose, and nowhere to put a month that
// isn't just a list) for a click-to-open accordion of every month since
// joining; "Team Salary" is the calculator exactly as it always was.
//
// (2026-12-15) My Salary needs no grant at all — everyone who reaches this
// page sees their own row. Team Salary (and Payroll Register/Attendance
// Register, which still show everyone with no self/team split of their own)
// stays behind the Access Control grant, ME.canSeeTeamSalary — loadSalaryPage()
// hides the Team Salary tab entirely and never fetches the employees dropdown
// for anyone without it, same as Leave Tracker hides Team Leaves from a
// non-approver.
let SAL_TAB = 'mine';
function salSwitchTab(tab) {
  SAL_TAB = tab;
  const mineTab = document.getElementById('salTabMine');
  const teamTab = document.getElementById('salTabTeam');
  if (mineTab) mineTab.classList.toggle('active', tab === 'mine');
  if (teamTab) teamTab.classList.toggle('active', tab === 'team');

  const teamBar = document.getElementById('salTeamBar');
  const teamNote = document.getElementById('salTeamNote');
  const teamResult = document.getElementById('salResult');
  const mineWrap = document.getElementById('salMineWrap');
  if (teamBar) teamBar.style.display = tab === 'team' ? '' : 'none';
  if (teamNote) teamNote.style.display = tab === 'team' ? '' : 'none';
  if (teamResult) teamResult.style.display = tab === 'team' ? '' : 'none';
  if (mineWrap) mineWrap.style.display = tab === 'mine' ? '' : 'none';
  if (tab === 'team') salTeamEmpChanged();
  if (tab === 'mine') {
    const amtEl = document.getElementById('salAmountMine');
    const freshAmount = (ME && ME.id) ? salBasicSalaryFor(ME.id) : 0;
    // Someone running payroll may have changed this since it was last read —
    // a stale cached month must not go on showing a figure from an old amount.
    if (amtEl && String(freshAmount || '') !== amtEl.value) SAL_MINE_CACHE = {};
    if (amtEl) amtEl.value = freshAmount || '';
    salMineRenderList();
  }
}

// The Employee dropdown changed (Team Salary) — pull that person's own Basic
// Salary off the Payroll Register instead of leaving the old one showing.
function salTeamEmpChanged() {
  const empId = Number(document.getElementById('salEmp').value);
  const amtEl = document.getElementById('salAmount');
  if (!amtEl) return;
  amtEl.value = empId ? (salBasicSalaryFor(empId) || '') : '';
  amtEl.placeholder = empId && !salBasicSalaryFor(empId)
    ? 'Not set — Payroll Register → Bulk-fill Basic Salary' : 'Pick an employee…';
}

// ── My Salary: a click-to-open month, not a picker ───────────────────────
// Every month from the viewer's own joining_date up to the current one
// (falling back to 12 trailing months when joining_date isn't on record),
// newest first, one open at a time — opening a different one closes
// whichever was open, the same single-open accordion Team Leaves uses for a
// name's months. SAL_RENDER_TARGET is pointed at the clicked row before
// calculating, so salRender() (and Copy/Request/Download, which call it
// again) land in that row rather than the Team Salary result area.
let SAL_MINE_MONTHS = null;     // [{ym, label}], built once per page load
let SAL_MINE_OPEN_YM = null;    // the one open row, or null
let SAL_MINE_CACHE = {};        // "ym|salary" -> the calculated result, to skip a repeat call

function salMineBuildMonths() {
  const months = [];
  const now = new Date();
  let cursor = new Date(now.getFullYear(), now.getMonth(), 1);
  let stop = null;
  if (ME && ME.joining_date) {
    const jm = /^(\d{4})-(\d{2})/.exec(ME.joining_date);
    if (jm) stop = new Date(Number(jm[1]), Number(jm[2]) - 1, 1);
  }
  if (!stop) stop = new Date(cursor.getFullYear(), cursor.getMonth() - 11, 1);
  while (cursor >= stop) {
    const ym = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
    months.push({ ym, label: salMonthName(ym) });
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
  }
  return months;
}

function salMineAmount() {
  const el = document.getElementById('salAmountMine');
  return Number(String((el && el.value) || '').replace(/[,\s₹]/g, ''));
}

function salMineRenderList() {
  const wrap = document.getElementById('salMonthList');
  if (!wrap) return;
  if (!SAL_MINE_MONTHS) SAL_MINE_MONTHS = salMineBuildMonths();
  wrap.innerHTML = SAL_MINE_MONTHS.map(m => {
    const open = SAL_MINE_OPEN_YM === m.ym;
    return `<div class="lv-user-group" style="margin-bottom:10px">
      <div class="lv-user-head" style="cursor:pointer" onclick="salMineToggleMonth('${m.ym}')">
        <span><span style="display:inline-block;transition:transform .15s;transform:rotate(${open ? 90 : 0}deg);margin-right:6px">▶</span>${m.label}</span>
      </div>
      <div id="salMineBody-${m.ym}" style="display:${open ? 'block' : 'none'};padding:14px"></div>
    </div>`;
  }).join('');
  if (SAL_MINE_OPEN_YM) salMineCalcMonth(SAL_MINE_OPEN_YM);
}

async function salMineToggleMonth(ym) {
  SAL_MINE_OPEN_YM = (SAL_MINE_OPEN_YM === ym) ? null : ym;
  salMineRenderList();
}

async function salMineCalcMonth(ym) {
  const body = document.getElementById('salMineBody-' + ym);
  if (!body) return;
  SAL_RENDER_TARGET = 'salMineBody-' + ym;
  const salary = salMineAmount();
  if (!Number.isFinite(salary) || salary <= 0) {
    body.innerHTML = '<div class="sal-warn">Your Basic Salary isn\'t set yet. Ask whoever runs payroll to set it on the Payroll Register\'s Bulk-fill Basic Salary.</div>';
    return;
  }
  const cacheKey = ym + '|' + salary;
  if (SAL_MINE_CACHE[cacheKey]) {
    SAL_LAST = SAL_MINE_CACHE[cacheKey].r;
    SAL_SLIP_STATUS = SAL_MINE_CACHE[cacheKey].status;
    salRender(SAL_LAST);
    return;
  }
  body.innerHTML = '<div class="sal-note">Reading the records…</div>';
  const [y, mo] = ym.split('-');
  const r = await api(`/api/salary/calculate?userId=${ME.id}&year=${Number(y)}&month=${Number(mo)}&salary=${salary}`);
  if (r.error) { body.innerHTML = `<div class="sal-warn">${salEsc(r.error)}</div>`; return; }
  r.registerExtra = (typeof prExtraFor === 'function') ? prExtraFor(ME.id, r.month) : { amount: 0, reason: '', advance: 0, advanceGiven: 0 };
  r.registerExtra.balance = (typeof prAdvanceBalanceAsOf === 'function') ? prAdvanceBalanceAsOf(ME.id, r.month) : 0;
  SAL_LAST = r;
  SAL_SLIP_STATUS = 'none';
  if (ME && ME.role !== 'admin') {
    try {
      const s = await api(`/api/salary/slip-request-status?employeeId=${ME.id}&month=${ym}`);
      if (s && s.status) SAL_SLIP_STATUS = s.status;
    } catch (e) { /* render with 'none' — the Request button still works */ }
  }
  SAL_MINE_CACHE[cacheKey] = { r, status: SAL_SLIP_STATUS };
  salRender(r);
}

// A changed salary amount invalidates every cached month (the number is part
// of the result), and recalculates whichever one is currently open.
function salMineAmountChanged() {
  SAL_MINE_CACHE = {};
  if (SAL_MINE_OPEN_YM) salMineCalcMonth(SAL_MINE_OPEN_YM);
}

async function loadSalaryPage() {
  // Basic Salary now lives on the server (2026-12-16), not this browser's
  // localStorage, so unlike before this page cannot just read it synchronously
  // off a key that was always already there — the cache has to be filled
  // first, exactly once, same as payroll.js's own prLoad() does for itself.
  if (typeof prFetchSalaries === 'function') await prFetchSalaries();

  const monthEl = document.getElementById('salMonth');
  // Default to the month just gone: payroll is run after a month ends, and the
  // current month's records are still being added to.
  if (monthEl && !monthEl.value) {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    monthEl.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  // No Team Salary grant: hide that tab outright and never touch
  // /api/salary/employees (that route is still guarded team-only server-side,
  // so fetching it here would just toast a 403 for no reason) — My Salary is
  // the only tab there is for this person.
  const teamTab = document.getElementById('salTabTeam');
  if (!(ME && ME.canSeeTeamSalary)) {
    if (teamTab) teamTab.style.display = 'none';
    SAL_TAB = 'mine';
    salSwitchTab('mine');
    return;
  }
  if (teamTab) teamTab.style.display = '';

  if (SAL_EMPLOYEES) { salSwitchTab(SAL_TAB); return; }
  const sel = document.getElementById('salEmp');
  if (!sel) return;
  sel.innerHTML = '<option value="">Loading…</option>';
  const r = await api('/api/salary/employees');
  if (r.error) {
    sel.innerHTML = '<option value="">Could not load</option>';
    showToast(r.error, 'error');
    return;
  }
  SAL_EMPLOYEES = r.employees || [];
  sel.innerHTML = '<option value="">Choose an employee…</option>' +
    SAL_EMPLOYEES.map(e => `<option value="${e.id}">${salEsc(e.name)}${e.department ? ' — ' + salEsc(e.department) : ''}</option>`).join('');
  salSwitchTab(SAL_TAB);
}

async function salCalculate() {
  SAL_RENDER_TARGET = 'salResult';
  const out = document.getElementById('salResult');
  const empId = Number(document.getElementById('salEmp').value);
  const ym = String(document.getElementById('salMonth').value || '');
  const salary = Number(String(document.getElementById('salAmount').value || '').replace(/[,\s₹]/g, ''));

  if (!empId) return showToast('Choose an employee first', 'error');
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return showToast('Choose a month', 'error');
  if (!Number.isFinite(salary) || salary <= 0) return showToast('No Basic Salary set for them — Payroll Register → Bulk-fill Basic Salary', 'error');

  out.innerHTML = '<div class="sal-note">Reading the records…</div>';
  const r = await api(`/api/salary/calculate?userId=${empId}&year=${Number(m[1])}&month=${Number(m[2])}&salary=${salary}`);
  if (r.error) {
    out.innerHTML = `<div class="sal-warn">${salEsc(r.error)}</div>`;
    return;
  }
  // Extra pay and an advance may have been entered against this same person
  // and month on the Payroll Register (prExtraFor, payroll.js). They are kept
  // in the browser only, same as a Register salary, so this reads the current
  // value rather than anything the calculator itself tracks.
  r.registerExtra = (typeof prExtraFor === 'function') ? prExtraFor(empId, r.month) : { amount: 0, reason: '', advance: 0, advanceGiven: 0 };
  r.registerExtra.balance = (typeof prAdvanceBalanceAsOf === 'function') ? prAdvanceBalanceAsOf(empId, r.month) : 0;
  SAL_LAST = r;

  // An admin downloads straight away, same as always — only everyone else's
  // slip is gated behind Simran's approval, so only they need this lookup.
  SAL_SLIP_STATUS = 'none';
  if (ME && ME.role !== 'admin') {
    try {
      const s = await api(`/api/salary/slip-request-status?employeeId=${empId}&month=${ym}`);
      if (s && s.status) SAL_SLIP_STATUS = s.status;
    } catch (e) { /* render with 'none' — the Request button still works */ }
  }
  salRender(r);
}

// Ask Simran Gurnani to allow this employee's slip for this month to be
// downloaded. Re-requesting after a rejection is allowed — it just files a
// fresh pending row (backend/routes/salary-slip-requests.js).
async function salRequestSlip() {
  if (!SAL_LAST) return;
  // Read the employee/month off the result itself, not the Team Salary
  // dropdown/month input — My Salary's accordion has neither.
  const empId = Number(SAL_LAST.employee && SAL_LAST.employee.id);
  const ym = String(SAL_LAST.month || '');
  const btn = document.getElementById('salSlipActionBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  try {
    const r = await api('/api/salary/slip-request', 'POST', { employeeId: empId, month: ym });
    if (r && r.error) { showToast(r.error, 'error'); if (btn) btn.disabled = false; return; }
    SAL_SLIP_STATUS = r.status || 'pending';
    // Keep My Salary's per-month cache in step — otherwise closing and
    // reopening this same month would show the stale pre-request status.
    for (const key in SAL_MINE_CACHE) if (SAL_MINE_CACHE[key].r === SAL_LAST) SAL_MINE_CACHE[key].status = SAL_SLIP_STATUS;
    showToast(SAL_SLIP_STATUS === 'approved' ? '✅ Already approved' : '📨 Sent to Simran Gurnani for approval');
    salRender(SAL_LAST);
  } catch (e) {
    showToast('Error: ' + e.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = '🔒 Request salary slip'; }
  }
}

// The Salary Calculator's own net salary covers leave/WFH/overtime only --
// extra pay and an advance are a Payroll Register concept layered on top at
// display time, the same way prCtc() in payroll.js layers them onto its own
// earned/payable total. Every place this page shows "the net" must go through
// this one function, or the header, the footer line, the copied text and the
// printed slip could each show a different number for the same month.
function salNetWithExtra(r) {
  const ex = r.registerExtra || { amount: 0, advance: 0, advanceGiven: 0 };
  // Advance Given is paid out through this same net, the month it is given --
  // the user's own call, and the Register's prCtc() does the identical +given
  // -advance so the two pages can never disagree on what this person actually
  // took home for the month.
  return Math.round((r.netSalary + (ex.amount || 0) + (ex.advanceGiven || 0) - (ex.advance || 0)) * 100) / 100;
}

function salRender(r) {
  const out = document.getElementById(SAL_RENDER_TARGET || 'salResult');
  if (!out) return;
  const line = (label, detail, amount, sign) => `
    <div class="sal-line${sign === '-' ? ' sal-minus' : sign === '+' ? ' sal-plus' : ''}">
      <div class="sal-line-l"><span class="sal-line-label">${label}</span>${detail ? `<span class="sal-line-detail">${detail}</span>` : ''}</div>
      <div class="sal-line-a">${sign === '-' ? '− ' : sign === '+' ? '+ ' : ''}${salRs(amount)}</div>
    </div>`;

  const ew = r.extraWorking, wfh = r.wfh, lv = r.leave;
  const reg = r.registerExtra || { amount: 0, reason: '', advance: 0 };
  const netFinal = salNetWithExtra(r);

  let html = `
    <div class="sal-card">
      <div class="sal-head">
        <div>
          <div class="sal-emp">${salEsc(r.employee.name)}</div>
          <div class="sal-sub">${salMonthName(r.month)} · ${r.totalDays} days · ${salRs(r.perDayRate)} a day · ${r.recordsRead} approved record${r.recordsRead === 1 ? '' : 's'} read</div>
        </div>
        <div class="sal-net">
          <div class="sal-net-label">Net salary</div>
          <div class="sal-net-amt">${salRs(netFinal)}</div>
        </div>
      </div>

      <div class="sal-lines">
        ${line('Base salary', '', r.monthlySalary, '')}
        ${ew.amount ? line('Extra working', `${ew.totalDayValue} day${ew.totalDayValue === 1 ? '' : 's'} earned over ${ew.days.length} date${ew.days.length === 1 ? '' : 's'}`, ew.amount, '+') : ''}
        ${lv.bonus ? line('Unused paid leave', `${lv.unusedPaidLeaves} paid leave not taken`, lv.bonus, '+') : ''}
        ${reg.amount ? line('Extra pay', reg.reason || 'entered on the Payroll Register, no reason recorded', reg.amount, '+') : ''}
        ${wfh.deduction ? line('Work from home', `${wfh.total} day${wfh.total === 1 ? '' : 's'}, ${wfh.allowed} free — ${wfh.excess} at half pay`, wfh.deduction, '-') : ''}
        ${lv.deduction ? line('Unpaid leave', `${lv.total} leave${lv.total === 1 ? '' : 's'}, ${lv.paid} paid — ${lv.unpaid} unpaid`, lv.deduction, '-') : ''}
        ${r.halfDay && r.halfDay.deduction ? line('Half day leave', `${r.halfDay.total} half day${r.halfDay.total === 1 ? '' : 's'}, half a day's pay each`, r.halfDay.deduction, '-') : ''}
        ${reg.advanceGiven ? line('Advance given', reg.advanceReason || 'entered on the Payroll Register, no reason recorded', reg.advanceGiven, '+') : ''}
        ${reg.advance ? line('Advance EMI', reg.advanceReason || 'entered on the Payroll Register, no reason recorded', reg.advance, '-') : ''}
        ${reg.balance ? `<div class="sal-line"><div class="sal-line-l"><span class="sal-line-label">Advance balance outstanding</span></div><div class="sal-line-a">${salRs(reg.balance)}</div></div>` : ''}
        <div class="sal-line sal-total">
          <div class="sal-line-l"><span class="sal-line-label">Net salary</span></div>
          <div class="sal-line-a">${salRs(netFinal)}</div>
        </div>
      </div>`;

  // ── The dates behind each line ───────────────────────────────────────
  const dateChips = arr => arr.map(d => `<span class="sal-chip">${salDay(d)}</span>`).join('');

  if (ew.days.length) {
    html += `<div class="sal-sec"><h3>Extra working</h3>
      <div class="sal-note" style="margin-bottom:8px">Under 3 hours on a date earns nothing; 3 to 6 hours is half a day; above 6 hours is a full day.</div>
      <table class="sal-tbl">
      <thead><tr><th>Date</th><th>Time worked</th><th>Counted as</th><th class="sal-r">Earned</th></tr></thead><tbody>` +
      ew.days.map(d => `<tr class="${d.kind === 'none' ? 'sal-nil' : ''}">
        <td>${salDay(d.date)}</td>
        <td>${salEsc(d.hours)}</td>
        <td>${d.kind === 'full' ? 'Full day' : d.kind === 'half' ? 'Half day' : '<span class="sal-why">Nothing</span>'}${
          d.kind === 'half' ? ' <span class="sal-why">(3–6h)</span>'
          : d.kind === 'none' ? ' <span class="sal-why">(under 3h)</span>' : ''}</td>
        <td class="sal-r">${salRs(d.amount)}</td></tr>`).join('') +
      `</tbody></table></div>`;
  }
  if (wfh.total) {
    html += `<div class="sal-sec"><h3>Work from home — ${wfh.total} day${wfh.total === 1 ? '' : 's'}</h3>
      <div class="sal-chips">${dateChips(wfh.dates)}</div>
      <div class="sal-note">${wfh.allowed} free each month; ${wfh.excess ? `${wfh.excess} beyond that cost half a day each` : 'nothing beyond that, so no deduction'}.</div></div>`;
  }
  if (lv.total) {
    html += `<div class="sal-sec"><h3>Full day leave — ${lv.total}</h3>
      <div class="sal-chips">${dateChips(lv.dates)}</div>
      <div class="sal-note">${lv.paid} paid${lv.unpaid ? `, ${lv.unpaid} unpaid at a full day each` : ''}.</div></div>`;
  }

  // ── Half day leave ───────────────────────────────────────────────────
  if (r.halfDay && r.halfDay.total) {
    html += `<div class="sal-sec"><h3>Half day leave — ${r.halfDay.total}</h3>
      <div class="sal-chips">${dateChips(r.halfDay.dates)}</div>
      <div class="sal-note">Half a day's pay each, from the first one — there is no free half day.</div></div>`;
  }

  // ── Extra pay with no reason: flagged here too, not just on the Register ──
  if (reg.amount && !reg.reason) {
    html += `<div class="sal-warn">
      <strong>${salRs(reg.amount)} of extra pay has no reason recorded.</strong>
      It is still included in this total. Add a reason on the Payroll Register.</div>`;
  }

  // ── Anything unusable, with the reason ───────────────────────────────
  const needs = (r.ignored || []).filter(i => i.needsAnswer);
  if (needs.length) {
    html += `<div class="sal-warn">
      <strong>${needs.length} record${needs.length === 1 ? '' : 's'} could not be read, and ${needs.length === 1 ? 'is' : 'are'} not in this total.</strong>
      <ul>${needs.map(i => `<li>${i.date ? salDay(i.date) + ' — ' : ''}${salEsc(i.reason)}${i.record && i.record.id ? ` <span class="sal-why">(request #${i.record.id})</span>` : ''}</li>`).join('')}</ul></div>`;
  }

  // Admin: straight to the PDF, as always. Anyone else needs Simran's
  // approval first — 'approved' behaves exactly like an admin from here on,
  // 'pending' shows no button at all (there is nothing to click), and
  // 'none'/'rejected' offer Request instead of Download.
  const isAdmin = ME && ME.role === 'admin';
  let slipAction;
  if (isAdmin || SAL_SLIP_STATUS === 'approved') {
    slipAction = `<button class="btn-primary" onclick="salPrintSlip()">⬇ Download salary slip (PDF)</button>`;
  } else if (SAL_SLIP_STATUS === 'pending') {
    slipAction = `<span class="sal-note" style="padding:9px 14px">⏳ Waiting for Simran Gurnani's approval</span>`;
  } else {
    slipAction = `<button class="btn-primary" id="salSlipActionBtn" onclick="salRequestSlip()">🔒 Request salary slip</button>`;
  }
  html += `<div class="sal-actions">
    <button class="btn-secondary" onclick="salCopy()">📋 Copy this breakdown</button>
    ${slipAction}
  </div>`;
  html += `</div>`;
  out.innerHTML = html;
}

// Plain text, for pasting into a message or a sheet note.
function salCopy() {
  const r = SAL_LAST;
  if (!r) return;
  const L = [];
  L.push(`${r.employee.name} — ${salMonthName(r.month)}`);
  L.push(`Base salary        ${salRs(r.monthlySalary)}`);
  L.push(`Per day            ${salRs(r.perDayRate)}  (${r.totalDays} days)`);
  if (r.extraWorking.amount) L.push(`Extra working    + ${salRs(r.extraWorking.amount)}  (${r.extraWorking.totalDayValue} day${r.extraWorking.totalDayValue === 1 ? '' : 's'})`);
  if (r.leave.bonus) L.push(`Unused leave     + ${salRs(r.leave.bonus)}`);
  const reg = r.registerExtra || { amount: 0, reason: '', advance: 0 };
  if (reg.amount) L.push(`Extra pay        + ${salRs(reg.amount)}  (${reg.reason || 'no reason recorded'})`);
  if (r.wfh.deduction) L.push(`WFH over limit   − ${salRs(r.wfh.deduction)}  (${r.wfh.excess} day${r.wfh.excess === 1 ? '' : 's'})`);
  if (r.leave.deduction) L.push(`Unpaid leave     − ${salRs(r.leave.deduction)}  (${r.leave.unpaid} leave${r.leave.unpaid === 1 ? '' : 's'})`);
  if (r.halfDay && r.halfDay.deduction) L.push(`Half day leave   − ${salRs(r.halfDay.deduction)}  (${r.halfDay.total} half day${r.halfDay.total === 1 ? '' : 's'})`);
  if (reg.advanceGiven) L.push(`Advance given    + ${salRs(reg.advanceGiven)}  (${reg.advanceReason || 'no reason recorded'})`);
  if (reg.advance) L.push(`Advance EMI      − ${salRs(reg.advance)}  (${reg.advanceReason || 'no reason recorded'})`);
  if (reg.balance) L.push(`Advance balance outstanding   ${salRs(reg.balance)}`);
  L.push(`NET SALARY         ${salRs(salNetWithExtra(r))}`);
  const needs = (r.ignored || []).filter(i => i.needsAnswer);
  if (needs.length) {
    L.push('');
    L.push('Could not be read: ' + needs.map(i => `${i.date ? salDay(i.date) + ' ' : ''}${i.reason}`).join('; '));
  }
  navigator.clipboard.writeText(L.join('\n'))
    .then(() => showToast('Breakdown copied'))
    .catch(() => showToast('Could not copy', 'error'));
}
