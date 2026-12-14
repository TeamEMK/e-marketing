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
// Download used to be one click for anyone who could reach this page at all.
// Since 2026-12-14 that still holds for an admin, but everyone else has to
// ask Simran Gurnani first (Approvals → Salary Slip) — 'none' | 'pending' |
// 'approved' | 'rejected', per the employee+month on screen right now.
let SAL_SLIP_STATUS = 'none';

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

async function loadSalaryPage() {
  const monthEl = document.getElementById('salMonth');
  // Default to the month just gone: payroll is run after a month ends, and the
  // current month's records are still being added to.
  if (monthEl && !monthEl.value) {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    monthEl.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  if (SAL_EMPLOYEES) return;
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
}

async function salCalculate() {
  const out = document.getElementById('salResult');
  const empId = Number(document.getElementById('salEmp').value);
  const ym = String(document.getElementById('salMonth').value || '');
  const salary = Number(String(document.getElementById('salAmount').value || '').replace(/[,\s₹]/g, ''));

  if (!empId) return showToast('Choose an employee first', 'error');
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return showToast('Choose a month', 'error');
  if (!Number.isFinite(salary) || salary <= 0) return showToast('Enter the monthly salary', 'error');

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
  const empId = Number(document.getElementById('salEmp').value);
  const ym = String(document.getElementById('salMonth').value || '');
  const btn = document.getElementById('salSlipActionBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  try {
    const r = await api('/api/salary/slip-request', 'POST', { employeeId: empId, month: ym });
    if (r && r.error) { showToast(r.error, 'error'); if (btn) btn.disabled = false; return; }
    SAL_SLIP_STATUS = r.status || 'pending';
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
  const out = document.getElementById('salResult');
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
