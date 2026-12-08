// ══════════════════════════════════════════════════════
// 🧾 PAYROLL REGISTER — one row per employee for a month, in the shape the
// accountant's sheet uses (backend/routes/salary.js, /api/salary/register).
//
// Five of the columns the server knows and fills: PL, A, HL, WFH, CW, all out
// of the same calculateSalary() the Salary Calculator page uses, so the two
// screens can never disagree about a person's month. WO is worked out from the
// calendar. P and Basic Salary the server cannot know, so they are typed here.
//
// Basic salaries are remembered in THIS BROWSER only (localStorage), never
// sent to the server and never stored in the database -- the same reason the
// Salary Calculator does not keep a salary. Clearing the browser clears them.
// ══════════════════════════════════════════════════════

let PR_DATA = null;                  // the last /register response
let PR_TYPED = { p: {}, wo: {}, basic: {}, payable: {} };   // what was typed over it

const prEsc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const prRs = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const prNum = v => { const n = Number(String(v == null ? '' : v).replace(/[,\s₹]/g, '')); return Number.isFinite(n) ? n : 0; };
const PR_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const prMonthName = ym => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  return m ? `${PR_MONTHS[Number(m[2]) - 1]}-${m[1]}` : String(ym || '');
};

// Salaries are keyed by person, not by month: a salary carries over until it
// is changed, which is how a payroll run actually works.
const PR_SALARY_KEY = 'payrollBasicSalaries';
function prLoadSalaries() {
  try { return JSON.parse(localStorage.getItem(PR_SALARY_KEY) || '{}') || {}; } catch { return {}; }
}
function prSaveSalaries() {
  try { localStorage.setItem(PR_SALARY_KEY, JSON.stringify(PR_TYPED.basic)); } catch {}
}

async function loadPayrollPage() {
  const monthEl = document.getElementById('prMonth');
  if (monthEl && !monthEl.value) {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);   // the month just gone
    monthEl.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  if (!PR_DATA) prLoad();
}

async function prLoad() {
  const out = document.getElementById('prResult');
  const ym = String(document.getElementById('prMonth').value || '');
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return showToast('Choose a month', 'error');

  out.innerHTML = '<div class="pr-note">Reading the records…</div>';
  const r = await api(`/api/salary/register?year=${Number(m[1])}&month=${Number(m[2])}`);
  if (r.error) { out.innerHTML = `<div class="pr-warn">${prEsc(r.error)}</div>`; return; }

  PR_DATA = r;
  // Week off starts at the calendar's answer, P at blank, salary at whatever
  // was typed for that person last time.
  PR_TYPED = { p: {}, wo: {}, basic: prLoadSalaries(), payable: {} };
  for (const row of r.rows) PR_TYPED.wo[row.id] = r.weekOff.total;
  prRender();
}

// P (days present) = days in the month − WO − PL − A.
//
// The ERP cannot measure this: the biometric punches are not mapped to users
// and seven people never punch. But it does not have to be measured — it is
// whatever is left of the month once the week offs and the days off are taken
// out, and every one of those IS known. A WFH day stays inside P, because the
// person worked; a half day stays inside P too, because they were there, and
// the half comes off in the payable line instead.
//
// This is a default, not a decision: type over the cell and the typed value
// wins from then on. Left alone, it follows WO as it is edited.
function prP(row) {
  if (PR_TYPED.p[row.id] != null && PR_TYPED.p[row.id] !== '') return prNum(PR_TYPED.p[row.id]);
  const wo = prNum(PR_TYPED.wo[row.id]);
  return Math.max(0, Math.round((PR_DATA.daysInMonth - wo - row.pl - row.a) * 100) / 100);
}

// PAYABLE DAYS = P + PL + WO + CW + bonus − WFH cut − half a day for each HL.
//
// With P and WO left at their defaults this comes to exactly `row.payableDays`,
// which the SERVER worked out with the same calculateSalary() the Salary
// Calculator uses — there is a test asserting the two are equal for every
// person in a month. The arithmetic is repeated here only so that editing P or
// WO moves the figure; it is not a second opinion.
//
// The two pieces that have to come from the server, because they are policy
// rather than counting: `bonusDays` (an extra day when the free paid leave was
// not taken) and `wfhCutDays` (half a day for each WFH beyond the free one).
// Leaving either out is exactly how this page once showed ₹35,000 for somebody
// the Salary Calculator paid ₹35,583.33.
//
// The P + PL + WO + CW part reproduces the accountant's sheet exactly (its five
// rows all read P + WO + CW, with PL, A, HL and WFH at zero). A is NOT added,
// because an absent day is the one that is not paid.
//
// HL is SUBTRACTED: a half day costs half a day's pay (settled 2026-12-08), so
// it has to pull payable down, not push it up. ⚠️ That means **P should count a
// half-day as a day present** — counting it as 0.5 in P as well would take the
// half off twice.
//
// ⚠️ WFH is neither added nor deducted -- the sheet shows the column but never a
// non-zero one, so what it should do has not been settled. Every payable cell
// can be typed over.
function prPayable(row) {
  if (PR_TYPED.payable[row.id] != null) return PR_TYPED.payable[row.id];
  const wo = prNum(PR_TYPED.wo[row.id]);
  return Math.round((prP(row) + row.pl + wo + row.cw
    + (row.bonusDays || 0) - (row.wfhCutDays || 0) - row.hl * 0.5) * 100) / 100;
}
function prCtc(row) {
  const basic = prNum(PR_TYPED.basic[row.id]);
  if (!basic) return 0;
  return Math.round((basic / PR_DATA.daysInMonth) * prPayable(row) * 100) / 100;
}

function prRender() {
  const r = PR_DATA;
  const out = document.getElementById('prResult');

  const cell = (kind, row, value, width) =>
    `<input class="pr-in" style="width:${width}" value="${value == null ? '' : prEsc(value)}"
       oninput="prType('${kind}',${row.id},this.value)" onfocus="this.select()">`;

  const body = r.rows.map(row => {
    const flag = row.needsAnswer
      ? ` <span class="pr-flag" title="${row.needsAnswer} record(s) on this person could not be read — see the Salary Calculator">!</span>` : '';
    const hl = row.hl ? `<span class="pr-hl" title="Half a day's pay each — counted as a present day in P, then half taken off">${row.hl}</span>` : '0';
    return `<tr>
      <td class="pr-name">${prEsc(row.name)}${flag}<span class="pr-dept">${prEsc(row.department)}</span></td>
      <td class="pr-c">${cell('p', row, prP(row), '52px')}</td>
      <td class="pr-c">${row.pl}</td>
      <td class="pr-c${row.a ? ' pr-bad' : ''}">${row.a}</td>
      <td class="pr-c">${hl}</td>
      <td class="pr-c">${row.wfh}${row.wfhCutDays ? `<span class="pr-hl" title="${row.wfhExcess} beyond the free one — ${row.wfhCutDays} day off"> −${row.wfhCutDays}</span>` : ''}</td>
      <td class="pr-c">${cell('wo', row, PR_TYPED.wo[row.id], '52px')}</td>
      <td class="pr-c">${row.cw}</td>
      <td class="pr-c pr-pay">${cell('payable', row, prPayable(row), '62px')}</td>
      <td class="pr-c">${cell('basic', row, PR_TYPED.basic[row.id], '92px')}</td>
      <td class="pr-c pr-ctc">${prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>'}</td>
    </tr>`;
  }).join('');

  const paid = r.rows.filter(x => prNum(PR_TYPED.basic[x.id]) > 0);
  const total = paid.reduce((s, x) => s + prCtc(x), 0);

  out.innerHTML = `
    <div class="pr-head">
      <div>
        <strong>${prMonthName(r.month)}</strong> · ${r.daysInMonth} days ·
        ${r.weekOff.total} week offs · ${r.rows.length} employees
        <div class="pr-note">
          Week off = every Sunday plus the last Saturday (${r.weekOff.sundays.length} + 1).
          PL, A, HL, WFH and CW come from approved leave records.
          <strong>P</strong> is worked out as days in month − WO − PL − A; type over it to change it. <strong>Basic Salary</strong> is yours to fill.
        </div>
      </div>
      <div class="pr-total">
        <div class="pr-total-label">Total for ${paid.length} with a salary</div>
        <div class="pr-total-amt">₹${prRs(total)}</div>
      </div>
    </div>

    <div class="pr-scroll"><table class="pr-tbl">
      <thead><tr>
        <th>Employee Name</th><th title="Days present = days in month − WO − PL − A. Type over it to change it.">P</th>
        <th title="Paid leave taken">PL</th><th title="Absent — full-day leave beyond the free one">A</th>
        <th title="Half day leave">HL</th><th title="One free a month; each one beyond that costs half a day">WFH</th>
        <th title="Week off — Sundays plus the last Saturday">WO</th>
        <th title="Compensatory work — approved extra working, in days">CW</th>
        <th title="P + PL + WO + CW + bonus − WFH cut − half a day per HL. Matches the Salary Calculator.">PAYABLE DAYS</th>
        <th>Basic Salary</th><th title="Basic ÷ days in month × payable days">Monthly CTC</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table></div>

    <div class="pr-note" style="margin-top:12px">
      <strong>P = ${r.daysInMonth} − WO − PL − A.</strong> Whatever is left of the month
      once the week offs and the days off come out. A WFH day stays in P — the person
      worked — and so does a half day, because they were there; the half comes off below.
      <br><strong>Payable days = P + PL + WO + CW + bonus − WFH cut − half a day for each HL.</strong>
      Someone who took nothing lands on ${r.daysInMonth + 1}: a full month plus one day,
      because the free paid leave went unused. One WFH day a month is free; each one
      beyond that costs half a day. A is not added back — an absent day is the one that
      is not paid. These are the same rules the Salary Calculator applies, and the two
      pages agree person by person. Every P, WO and payable cell can be typed over.
      Monthly CTC = Basic ÷ ${r.daysInMonth} × payable days.
      Basic salaries stay in this browser only — they are never sent to the server.
    </div>

    <div class="pr-actions">
      <button class="btn-secondary" onclick="prClearSalaries()">Clear saved salaries</button>
      <button class="btn-primary" onclick="prExport()">⬇ Download as CSV</button>
    </div>`;
}

// A typed cell redraws only the figures that depend on it, so the input keeps
// focus and the caret does not jump while somebody is typing.
function prType(kind, id, value) {
  const row = PR_DATA.rows.find(x => x.id === id);
  if (!row) return;
  if (kind === 'payable') PR_TYPED.payable[id] = value === '' ? null : prNum(value);
  else PR_TYPED[kind][id] = value;
  if (kind === 'basic') prSaveSalaries();

  const tr = document.querySelectorAll('#prResult .pr-tbl tbody tr')[PR_DATA.rows.indexOf(row)];
  if (tr) {
    // P follows the week offs while nobody has typed over it.
    if (kind === 'wo' && (PR_TYPED.p[id] == null || PR_TYPED.p[id] === '')) {
      const pc = tr.querySelector('td:nth-child(2) .pr-in');
      if (pc) pc.value = prP(row);
    }
    if (kind !== 'payable') {
      const pay = tr.querySelector('.pr-pay .pr-in');
      if (pay && PR_TYPED.payable[id] == null) pay.value = prPayable(row);
    }
    const ctc = tr.querySelector('.pr-ctc');
    if (ctc) ctc.innerHTML = prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>';
  }
  const paid = PR_DATA.rows.filter(x => prNum(PR_TYPED.basic[x.id]) > 0);
  const amt = document.querySelector('#prResult .pr-total-amt');
  const lbl = document.querySelector('#prResult .pr-total-label');
  if (amt) amt.textContent = '₹' + prRs(paid.reduce((s, x) => s + prCtc(x), 0));
  if (lbl) lbl.textContent = `Total for ${paid.length} with a salary`;
}

function prClearSalaries() {
  if (!confirm('Forget every saved basic salary in this browser?')) return;
  PR_TYPED.basic = {};
  try { localStorage.removeItem(PR_SALARY_KEY); } catch {}
  prRender();
  showToast('Saved salaries cleared');
}

function prExport() {
  const r = PR_DATA;
  const q = s => /[",\n]/.test(String(s)) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s);
  const lines = [['Employee Name', 'Department', 'P', 'PL', 'A', 'HL', 'WFH', 'WO', 'CW',
                  'PAYABLE DAYS', 'Basic Salary', 'Monthly CTC'].join(',')];
  for (const row of r.rows) {
    lines.push([row.name, row.department, prP(row), row.pl, row.a, row.hl,
      row.wfh, prNum(PR_TYPED.wo[row.id]), row.cw, prPayable(row),
      prNum(PR_TYPED.basic[row.id]) || '', prCtc(row) || ''].map(q).join(','));
  }
  // The month and the divisor travel with the file: a CTC column means nothing
  // six months later without knowing what it was divided by.
  lines.push('');
  lines.push(q(`${prMonthName(r.month)} — ${r.daysInMonth} days, ${r.weekOff.total} week offs ` +
    `(every Sunday plus the last Saturday). Monthly CTC = Basic / ${r.daysInMonth} x payable days.`));

  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Payroll Register ${prMonthName(r.month)}.csv`;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  showToast('CSV downloaded');
}
