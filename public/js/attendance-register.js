// ══════════════════════════════════════════════════════
// 📋 ATTENDANCE REGISTER — everyone's day-by-day month, in one calendar grid.
// backend/routes/salary.js, /api/salary/attendance-register. Same viewer
// gate as Team Salary / Payroll Register: ME.canSeeTeamSalary (2026-12-15 —
// My Salary split off and needs no grant, this page still does).
//
// View only, on purpose: the server has no honest in/out time to show (the
// biometric punches are not mapped to ERP user ids yet -- see the note on
// /api/salary/attendance-register), so every status here comes from the
// SAME approved leave_requests the Payroll Register and Salary Calculator
// already use. Nothing new is guessed about anyone's day.
// ══════════════════════════════════════════════════════

let AR_DATA = null;          // the last /attendance-register response
let AR_SEARCH = '';

const arEsc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const AR_WEEKDAY = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

const AR_STATUS = {
  P:    { cls: 'ar-p',    label: 'Present' },
  PL:   { cls: 'ar-pl',   label: 'Paid Leave' },
  A:    { cls: 'ar-a',    label: 'Absent (unpaid leave)' },
  HL:   { cls: 'ar-hl',   label: 'Half Day Leave' },
  PWFH: { cls: 'ar-pwfh', label: 'Paid WFH (free quota)' },
  WFH:  { cls: 'ar-wfh',  label: 'WFH (chargeable)' },
  WO:   { cls: 'ar-wo',   label: 'Week Off' },
  H:    { cls: 'ar-h',    label: 'Holiday' },
};

async function loadAttendanceRegisterPage() {
  const monthEl = document.getElementById('arMonth');
  if (monthEl && !monthEl.value) {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);   // the month just gone
    monthEl.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  if (!AR_DATA) arLoad();
}

async function arLoad() {
  const out = document.getElementById('arResult');
  const ym = (document.getElementById('arMonth') || {}).value;
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!m) { out.innerHTML = '<div class="pr-empty">Pick a month.</div>'; return; }
  out.innerHTML = '<div class="pr-empty">Loading…</div>';
  try {
    const r = await fetch(`/api/salary/attendance-register?year=${m[1]}&month=${Number(m[2])}`);
    const data = await r.json();
    if (!r.ok) { out.innerHTML = `<div class="pr-empty">${arEsc(data.error || 'Could not load')}</div>`; return; }
    AR_DATA = data;
    arRender();
  } catch (e) {
    out.innerHTML = `<div class="pr-empty">${arEsc(e.message || 'Could not load')}</div>`;
  }
}

function arSetSearch(v) { AR_SEARCH = String(v || '').trim().toLowerCase(); arRender(); }

function arRender() {
  const out = document.getElementById('arResult');
  if (!AR_DATA) { out.innerHTML = '<div class="pr-empty">Pick a month and load.</div>'; return; }
  const { daysInMonth, employees, holidays } = AR_DATA;

  const [year, month] = AR_DATA.month.split('-').map(Number);
  const dayCols = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const w = new Date(year, month - 1, d).getDay();
    dayCols.push({ d, wd: AR_WEEKDAY[w], weekend: w === 0 });
  }

  const filtered = employees.filter(e =>
    !AR_SEARCH || e.name.toLowerCase().includes(AR_SEARCH) || (e.department || '').toLowerCase().includes(AR_SEARCH));

  const headerRow1 = dayCols.map(c => `<th class="ar-c${c.weekend ? ' ar-weekend' : ''}">${c.d}</th>`).join('');
  const headerRow2 = dayCols.map(c => `<th class="ar-c ar-wd${c.weekend ? ' ar-weekend' : ''}">${c.wd}</th>`).join('');

  const bodyRows = filtered.map(e => {
    const cells = dayCols.map(c => {
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(c.d).padStart(2, '0')}`;
      const day = e.days[iso] || { status: 'P' };
      const meta = AR_STATUS[day.status] || AR_STATUS.P;
      let title = meta.label;
      if (day.label) title += `: ${day.label}`;
      if (day.cw) title += ` — plus extra working that day (${day.cw.kind === 'full' ? 'full day' : day.cw.kind === 'half' ? 'half day' : 'under the paid minimum'})`;
      const cwDot = day.cw ? '<span class="ar-cw-dot" title="Extra working (CW) that day"></span>' : '';
      return `<td class="ar-c ${meta.cls}" title="${arEsc(title)}">${day.status === 'P' ? '' : day.status}${cwDot}</td>`;
    }).join('');
    return `<tr>
      <td class="ar-name">${arEsc(e.name)}<span class="ar-dept">${arEsc(e.department)}</span></td>
      ${cells}
    </tr>`;
  }).join('');

  out.innerHTML = `
    <div class="ar-head">
      <div>Employees: <strong>${filtered.length}</strong>${AR_SEARCH ? ` of ${employees.length}` : ''}
        · Week offs this month: <strong>${AR_DATA.weekOff.total}</strong>
        · Holidays: <strong>${holidays.length}</strong></div>
    </div>
    <div class="ar-filters">
      <input class="ar-search" type="text" placeholder="Search name / department…"
             value="${arEsc(AR_SEARCH)}" oninput="arSetSearch(this.value)">
    </div>
    <div class="ar-scroll">
      <table class="ar-tbl">
        <thead>
          <tr><th class="ar-name-h" rowspan="2">Employee</th>${headerRow1}</tr>
          <tr>${headerRow2}</tr>
        </thead>
        <tbody>
          ${bodyRows || `<tr><td colspan="${daysInMonth + 1}" class="pr-empty">No employees match.</td></tr>`}
        </tbody>
      </table>
    </div>
    <div class="pr-note pr-legend">
      <strong>Column key:</strong>
      P = Present (no leave on record — not a verified punch) ·
      PL = Paid Leave · A = Absent (unpaid leave) · HL = Half Day Leave ·
      PWFH = Paid WFH (free quota) · WFH = chargeable WFH ·
      WO = Week Off · H = Holiday ·
      <span class="ar-cw-dot" style="margin-left:4px"></span> = extra working (CW) that day.
      <br>In/out punch times are not shown yet — the biometric machine's codes are not mapped to everyone's ERP account.
    </div>`;
}
