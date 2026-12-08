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
let PR_TYPED = { p: {}, wo: {}, basic: {}, payable: {}, extra: {}, reason: {}, advance: {} };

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

// Extra pay is kept per MONTH, not per person: a bonus paid in November must
// not reappear in December the way a salary carries over. Same browser-only
// rule as the salaries — none of it is sent to the server.
const PR_EXTRA_KEY = 'payrollExtraPay';
function prAllExtra() {
  try { return JSON.parse(localStorage.getItem(PR_EXTRA_KEY) || '{}') || {}; } catch { return {}; }
}
function prLoadExtra(month) {
  const m = prAllExtra()[month] || {};
  const extra = {}, reason = {}, advance = {};
  for (const id of Object.keys(m)) {
    extra[id] = m[id].amount; reason[id] = m[id].reason; advance[id] = m[id].advance;
  }
  return { extra, reason, advance };
}
function prSaveExtra() {
  try {
    const all = prAllExtra();
    const m = {};
    const ids = new Set([...Object.keys(PR_TYPED.extra), ...Object.keys(PR_TYPED.advance)]);
    for (const id of ids) {
      const amount = PR_TYPED.extra[id], reason = PR_TYPED.reason[id], advance = PR_TYPED.advance[id];
      if (prNum(amount) > 0 || prNum(advance) > 0 || String(reason || '').trim()) {
        m[id] = { amount, reason, advance };
      }
    }
    if (Object.keys(m).length) all[PR_DATA.month] = m; else delete all[PR_DATA.month];
    localStorage.setItem(PR_EXTRA_KEY, JSON.stringify(all));
  } catch {}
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
  const kept = prLoadExtra(r.month);
  PR_TYPED = { p: {}, wo: {}, basic: prLoadSalaries(), payable: {},
               extra: kept.extra, reason: kept.reason, advance: kept.advance };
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
// ⚠️ Absent days are NOT taken out here any more. The sheet reads as a
// working now — the plus columns add up to a total, then the minuses come off
// it — so absent has to be visible as its own deduction further along rather
// than quietly missing from P. P is what is left of the month after the week
// offs and the paid leave.
function prP(row) {
  if (PR_TYPED.p[row.id] != null && PR_TYPED.p[row.id] !== '') return prNum(PR_TYPED.p[row.id]);
  const wo = prNum(PR_TYPED.wo[row.id]);
  return Math.max(0, Math.round((PR_DATA.daysInMonth - wo - row.pl) * 100) / 100);
}

// The sheet is laid out as a working, left to right, so that anybody can read
// off how the figure was reached:
//
//   P + PL + WO + bonus  =  TOTAL DAYS
//   TOTAL DAYS − WFH cut =  PAYABLE DAYS
//   Basic ÷ days × payable + overtime − absent − half day − advance  =  CTC
//
// Nothing moved in the arithmetic, only in where it is shown: overtime, absent
// and half day used to be folded into payable days and are now money columns
// of their own. The total still comes out at exactly the Salary Calculator's
// net (advance aside, which is new), and a test holds the two equal for every
// person in the month.
//
// Advance is the one figure with no source anywhere — a cash advance against
// this month's pay — so it is typed in like the salary.

const prTotalDays = row =>
  Math.round((prP(row) + row.pl + prNum(PR_TYPED.wo[row.id]) + (row.bonusDays || 0)) * 100) / 100;

// PAYABLE DAYS = TOTAL − WFH cut.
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
  return Math.round((prTotalDays(row) - (row.wfhCutDays || 0)) * 100) / 100;
}
// Extra pay is a flat amount on top of the earned salary — a bonus, an
// incentive, an arrear. It is NOT per-day and is not touched by payable days.
const prExtra = row => prNum(PR_TYPED.extra[row.id]);
const prReason = row => String(PR_TYPED.reason[row.id] || '').trim();
// Money leaving the company with no reason written against it is the one thing
// this page must not let through quietly.
const prNeedsReason = row => prExtra(row) > 0 && !prReason(row);

// The money half of the working. Every piece is a day count turned into rupees
// at the same per-day rate, so the columns can be read down and checked by hand.
const prRate = row => prNum(PR_TYPED.basic[row.id]) / PR_DATA.daysInMonth;
const prEarned = row => Math.round(prRate(row) * prPayable(row) * 100) / 100;
const prOvertime = row => Math.round(prRate(row) * row.cw * 100) / 100;
const prAbsentCut = row => Math.round(prRate(row) * row.a * 100) / 100;
const prHalfCut = row => Math.round(prRate(row) * (row.halfDayCutDays || 0) * 100) / 100;
const prAdvance = row => prNum(PR_TYPED.advance[row.id]);

// A money cell, with the day count that produced it kept beside it.
//
// ⚠️ Never print a rupee figure worked out from a salary nobody has typed: the
// rate is then 0, and "0.00" reads as "earned nothing" when it really means
// "no salary entered yet". Show the days instead until there is a salary —
// which also puts the counts back on screen, since moving overtime, absent and
// half day into money columns took the day numbers off the sheet entirely.
//
// Shared by the full redraw and by the per-row refresh after a keystroke, so
// the two cannot render the same cell differently.
function prMoneyCell(amount, days, cls, unit) {
  if (!days) return '<span class="pr-dim">—</span>';
  const d = `<span class="pr-days">${days}${unit}</span>`;
  if (!amount) return d;                      // days known, no salary to price them with
  return `<span class="${cls}">${prRs(amount)}</span> ${d}`;
}

function prCtc(row) {
  const basic = prNum(PR_TYPED.basic[row.id]);
  const extra = prExtra(row);
  if (!basic && !extra) return 0;
  // Rounded once, from the unrounded parts, for the reason the backend
  // documents: rounding each line first and adding those drifts by a paisa.
  const rate = prRate(row);
  const exact = rate * prPayable(row) + rate * row.cw + extra
    - rate * row.a - rate * (row.halfDayCutDays || 0) - prAdvance(row);
  return Math.round(exact * 100) / 100;
}

// ── Filtering and sorting ────────────────────────────────────────────────
// Forty-five rows and thirteen columns is more than anyone scans by eye, so
// the sheet can be narrowed and reordered. Neither touches the data: typed
// values are keyed by person, not by position, and the figures a row shows do
// not depend on which other rows are on screen.
let PR_FILTER = { q: '', dept: '', show: 'all' };
let PR_SORT = { col: '', dir: 1 };

const PR_SHOW = {
  all: ['Everyone', () => true],
  movers: ['Only rows with leave, WFH or CW', r => r.pl || r.a || r.hl || r.wfh || r.cw],
  deductions: ['Only rows losing pay', r => r.a || r.hl || r.wfhCutDays],
  filled: ['Only rows with a salary', r => prNum(PR_TYPED.basic[r.id]) > 0 || prExtra(r) > 0],
  blank: ['Only rows with no salary yet', r => !prNum(PR_TYPED.basic[r.id]) && !prExtra(r)],
  extra: ['Only rows with extra pay', r => prExtra(r) > 0],
  noreason: ['Only extra pay with no reason', prNeedsReason],
};

// What each sortable column holds, so sorting reads the SHOWN value rather
// than the raw record — a typed P or payable must sort by what is on screen.
const PR_COL = {
  name: r => r.name.toLowerCase(), dept: r => (r.department || '').toLowerCase(),
  p: prP, pl: r => r.pl, a: prAbsentCut, hl: prHalfCut, wfh: r => r.wfh,
  wo: r => prNum(PR_TYPED.wo[r.id]), cw: prOvertime, bonus: r => r.bonusDays || 0,
  total: prTotalDays, payable: prPayable, basic: r => prNum(PR_TYPED.basic[r.id]),
  advance: prAdvance, extra: prExtra, ctc: prCtc,
};

function prVisible() {
  const q = PR_FILTER.q.trim().toLowerCase();
  const pass = PR_SHOW[PR_FILTER.show] ? PR_SHOW[PR_FILTER.show][1] : () => true;
  let rows = PR_DATA.rows.filter(r =>
    (!q || r.name.toLowerCase().includes(q) || (r.department || '').toLowerCase().includes(q)) &&
    (!PR_FILTER.dept || r.department === PR_FILTER.dept) &&
    pass(r));
  if (PR_SORT.col && PR_COL[PR_SORT.col]) {
    const get = PR_COL[PR_SORT.col];
    rows = rows.slice().sort((a, b) => {
      const x = get(a), y = get(b);
      if (x === y) return a.name.localeCompare(b.name);     // a stable, readable tie-break
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * PR_SORT.dir;
    });
  }
  return rows;
}

// prRender replaces the whole block, so the search box would lose focus after
// every single keystroke. Put the caret back where it was.
function prSetFilter(what, value) {
  const box = document.getElementById('prQ');
  const at = box && document.activeElement === box ? box.selectionStart : null;
  PR_FILTER[what] = value;
  prRender();
  if (at != null) {
    const again = document.getElementById('prQ');
    if (again) { again.focus(); again.setSelectionRange(at, at); }
  }
}
function prSort(col) {
  PR_SORT = PR_SORT.col === col ? { col, dir: -PR_SORT.dir } : { col, dir: 1 };
  prRender();
}
function prClearFilter() { PR_FILTER = { q: '', dept: '', show: 'all' }; prRender(); }

function prRender() {
  const r = PR_DATA;
  const out = document.getElementById('prResult');

  const cell = (kind, row, value, width) =>
    `<input class="pr-in" style="width:${width}" value="${value == null ? '' : prEsc(value)}"
       oninput="prType('${kind}',${row.id},this.value)" onfocus="this.select()">`;

  // The reason box only matters once there is extra pay, so it stays quiet
  // until then and turns red the moment money is entered without one.
  const reasonCell = row => `<input class="pr-in pr-in-text${prNeedsReason(row) ? ' pr-missing' : ''}"
       placeholder="${prExtra(row) > 0 ? 'Reason required' : '—'}"
       title="${prExtra(row) > 0 ? 'Say why this extra pay is being given' : 'Only needed when there is extra pay'}"
       value="${prEsc(PR_TYPED.reason[row.id] || '')}"
       oninput="prType('reason',${row.id},this.value)">`;

  const shown = prVisible();
  const body = shown.map(row => {
    const flag = row.needsAnswer
      ? ` <span class="pr-flag" title="${row.needsAnswer} record(s) on this person could not be read — see the Salary Calculator">!</span>` : '';
    const hl = row.hl ? `<span class="pr-hl" title="Half a day's pay each — counted as a present day in P, then half taken off">${row.hl}</span>` : '0';
    // Keyed by person, not by position: once rows can be filtered and sorted,
    // the row a typed cell belongs to can no longer be found by its index.
    const money = prMoneyCell;
    return `<tr data-id="${row.id}">
      <td class="pr-name">${prEsc(row.name)}${flag}<span class="pr-dept">${prEsc(row.department)}</span></td>

      <td class="pr-c">${cell('p', row, prP(row), '52px')}</td>
      <td class="pr-c">${row.pl}</td>
      <td class="pr-c">${cell('wo', row, PR_TYPED.wo[row.id], '52px')}</td>
      <td class="pr-c">${row.bonusDays ? `<span class="pr-good">+${row.bonusDays}</span>` : '0'}</td>
      <td class="pr-c pr-sum">${prTotalDays(row)}</td>

      <td class="pr-c">${row.wfh}${row.wfhCutDays ? `<span class="pr-hl" title="${row.wfhExcess} beyond the free one — ${row.wfhCutDays} day off"> −${row.wfhCutDays}</span>` : ''}</td>
      <td class="pr-c pr-pay">${cell('payable', row, prPayable(row), '62px')}</td>

      <td class="pr-c">${cell('basic', row, PR_TYPED.basic[row.id], '92px')}</td>
      <td class="pr-c pr-money" title="Basic ÷ ${r.daysInMonth} × ${prPayable(row)} payable days">${
        prEarned(row) ? prRs(prEarned(row)) : '<span class="pr-dim">—</span>'}</td>
      <td class="pr-c pr-money" title="${row.cw} day(s) of approved extra working">${money(prOvertime(row), row.cw, 'pr-good', 'd')}</td>
      <td class="pr-c pr-money" title="${row.a} absent day(s), a full day's pay each">${money(prAbsentCut(row), row.a, 'pr-bad', 'd')}</td>
      <td class="pr-c pr-money" title="${row.hl} half day(s), half a day's pay each">${money(prHalfCut(row), row.hl, 'pr-bad', ' HL')}</td>
      <td class="pr-c">${cell('advance', row, PR_TYPED.advance[row.id], '84px')}</td>
      <td class="pr-c">${cell('extra', row, PR_TYPED.extra[row.id], '84px')}</td>
      <td class="pr-c pr-reason">${reasonCell(row)}</td>
      <td class="pr-c pr-ctc">${prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>'}</td>
    </tr>`;
  }).join('');

  // The total follows what is on screen, and its label says so — a department
  // filter is usually a question about that department's wage bill.
  const paid = shown.filter(x => prNum(PR_TYPED.basic[x.id]) > 0 || prExtra(x) > 0);
  const total = paid.reduce((s, x) => s + prCtc(x), 0);
  // The missing-reason check deliberately covers EVERY row, filtered out or
  // not: payroll is one document, and a problem must not be hideable behind a
  // filter.
  const missing = r.rows.filter(prNeedsReason);
  const filtered = shown.length !== r.rows.length;

  const depts = [...new Set(r.rows.map(x => x.department).filter(Boolean))].sort();
  const arrow = c => PR_SORT.col !== c ? '' : (PR_SORT.dir === 1 ? ' ▲' : ' ▼');
  const th = (col, label, title) =>
    `<th class="pr-sortable${PR_SORT.col === col ? ' pr-sorted' : ''}" title="${title}" onclick="prSort('${col}')">${label}${arrow(col)}</th>`;

  out.innerHTML = `
    <div class="pr-head">
      <div>
        <strong>${prMonthName(r.month)}</strong> · ${r.daysInMonth} days ·
        ${r.weekOff.total} week offs · ${r.rows.length} employees
        <div class="pr-note">
          Week off = every Sunday plus the last Saturday (${r.weekOff.sundays.length} + 1).
          PL, A, HL, WFH and CW come from approved leave records.
          <strong>P</strong> is worked out as days in month − WO − PL; type over it to change it. <strong>Basic Salary</strong> and <strong>Advance</strong> are yours to fill.
        </div>
      </div>
      <div class="pr-total">
        <div class="pr-total-label">Total for ${paid.length}${filtered ? ' shown' : ''} with a salary</div>
        <div class="pr-total-amt">₹${prRs(total)}</div>
      </div>
    </div>

    <div class="pr-filters">
      <input id="prQ" class="pr-search" type="search" placeholder="Search a name or department…"
             value="${prEsc(PR_FILTER.q)}" oninput="prSetFilter('q',this.value)">
      <select onchange="prSetFilter('dept',this.value)">
        <option value="">All departments</option>
        ${depts.map(d => `<option value="${prEsc(d)}"${PR_FILTER.dept === d ? ' selected' : ''}>${prEsc(d)}</option>`).join('')}
      </select>
      <select onchange="prSetFilter('show',this.value)">
        ${Object.entries(PR_SHOW).map(([k, v]) =>
          `<option value="${k}"${PR_FILTER.show === k ? ' selected' : ''}>${v[0]}</option>`).join('')}
      </select>
      <span class="pr-count">${shown.length} of ${r.rows.length}</span>
      ${filtered || PR_SORT.col ? `<button class="pr-clear" onclick="prClearFilter();PR_SORT={col:'',dir:1};prRender()">Clear</button>` : ''}
    </div>

    <div class="pr-scroll"><table class="pr-tbl">
      <thead>
      <tr class="pr-group">
        <th></th>
        <th colspan="4">Days earned  ( + )</th>
        <th rowspan="2" class="pr-sum pr-sortable" title="P + PL + WO + bonus. Click to sort." onclick="prSort('total')">TOTAL<br>DAYS</th>
        <th colspan="1">Days lost  ( − )</th>
        <th rowspan="2" class="pr-pay pr-sortable" title="TOTAL DAYS − WFH cut. Click to sort." onclick="prSort('payable')">PAYABLE<br>DAYS</th>
        <th colspan="3">Money earned  ( + )</th>
        <th colspan="3">Money deducted  ( − )</th>
        <th colspan="2">Extra pay  ( + )</th>
        <th rowspan="2" class="pr-ctc pr-sortable" title="Earned + overtime + extra pay − absent − half day − advance. Click to sort." onclick="prSort('ctc')">MONTHLY<br>CTC</th>
      </tr>
      <tr>
        ${th('name', 'Employee Name', 'Click to sort by name')}
        ${th('p', 'P', 'Days present = days in month − WO − PL. Absent days are deducted further along, not taken out here. Type over it to change it.')}
        ${th('pl', 'PL', 'Paid leave taken — one a month is free. Click to sort.')}
        ${th('wo', 'WO', 'Week off — every Sunday plus the last Saturday. Click to sort.')}
        ${th('bonus', 'Bonus', 'One extra day when the free paid leave went unused. Click to sort.')}
        ${th('wfh', 'WFH', 'One free a month; each one beyond that costs half a day. Click to sort.')}
        ${th('basic', 'Basic Salary', 'The monthly salary. Type it in. Click to sort.')}
        <th title="Basic ÷ days in month × payable days">Earned</th>
        ${th('cw', 'Overtime', 'Approved extra working. Under 3 hours on a date earns nothing, 3–6 hours is half a day, above 6 hours a full day. Click to sort.')}
        ${th('a', 'Absent', 'A full day\'s pay for each absent day. Click to sort.')}
        ${th('hl', 'Half day', 'Half a day\'s pay for each half day. Click to sort.')}
        ${th('advance', 'Advance', 'Cash already taken against this month. Type it in. Click to sort.')}
        ${th('extra', 'Extra Pay', 'A flat amount on top — a bonus, an incentive, an arrear. Not per day. Click to sort.')}
        <th title="Required whenever there is extra pay">Reason</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>${shown.length ? '' : '<div class="pr-empty">Nothing matches that filter.</div>'}</div>

    <div class="pr-note" style="margin-top:12px">
      <strong>The sheet reads left to right as a working.</strong>
      <br><strong>Days:</strong> P + PL + WO + bonus = <strong>TOTAL DAYS</strong>, then
      the WFH cut comes off to give <strong>PAYABLE DAYS</strong>.
      P is ${r.daysInMonth} − WO − PL; absent days are not taken out there, they are
      deducted in money further along so you can see them. One paid leave a month is
      free, and not taking it pays the bonus day. One WFH day a month is free; each one
      beyond that costs half a day.
      <br><strong>Money:</strong> Basic ÷ ${r.daysInMonth} × payable days = <strong>Earned</strong>,
      then + overtime + extra pay − absent − half day − advance = <strong>Monthly CTC</strong>.
      Overtime: under 3 hours on a date earns nothing, 3 to 6 hours is half a day,
      above 6 hours a full day. A half day costs half a day's pay.
      <br>These are the same rules the Salary Calculator applies, and the two pages agree
      person by person. P, WO and payable can be typed over. Extra pay needs a reason
      before the CSV will download. Basic salaries stay in this browser and carry to the
      next month; extra pay and advance are kept against this month alone. Nothing here
      is ever sent to the server.
    </div>

    <div id="prMissing" class="pr-warn" style="display:${missing.length ? 'block' : 'none'}">
      <strong><span id="prMissingN">${missing.length}</span> row(s) have extra pay with no reason.</strong>
      Write why the money is being paid. The CSV will not download until every one has a reason.
      <div id="prMissingWho" class="pr-note">${missing.map(m => prEsc(m.name)).join(', ')}</div>
    </div>

    <div class="pr-actions">
      <button class="btn-secondary" onclick="prClearSalaries()">Clear saved salaries</button>
      <button class="btn-primary" onclick="prExport()">⬇ Download as CSV</button>
    </div>`;
}

// Keep the banner in step while someone types, without redrawing the table.
function prShowMissing() {
  const missing = PR_DATA.rows.filter(prNeedsReason);
  const box = document.getElementById('prMissing');
  if (!box) return;
  box.style.display = missing.length ? 'block' : 'none';
  const n = document.getElementById('prMissingN');
  const who = document.getElementById('prMissingWho');
  if (n) n.textContent = missing.length;
  if (who) who.textContent = missing.map(m => m.name).join(', ');
}

// A typed cell redraws only the figures that depend on it, so the input keeps
// focus and the caret does not jump while somebody is typing.
function prType(kind, id, value) {
  const row = PR_DATA.rows.find(x => x.id === id);
  if (!row) return;
  if (kind === 'payable') PR_TYPED.payable[id] = value === '' ? null : prNum(value);
  else PR_TYPED[kind][id] = value;
  if (kind === 'basic') prSaveSalaries();
  if (kind === 'extra' || kind === 'reason' || kind === 'advance') prSaveExtra();

  // By id, not by index: with a filter or a sort on, the row's position in
  // PR_DATA.rows is no longer its position on screen.
  const tr = document.querySelector(`#prResult .pr-tbl tbody tr[data-id="${id}"]`);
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
    // Typing an amount is what makes the reason box compulsory, so its red
    // state has to follow the amount keystroke by keystroke, not on redraw.
    if (kind === 'extra' || kind === 'reason') {
      const box = tr.querySelector('.pr-reason .pr-in');
      if (box) {
        box.classList.toggle('pr-missing', prNeedsReason(row));
        box.placeholder = prExtra(row) > 0 ? 'Reason required' : '—';
      }
      prShowMissing();
    }
    // Every money cell is the per-day rate times a day count, so typing a
    // salary — or anything that moves payable days — changes all of them, not
    // just the total. They used to be left stale until the next full redraw,
    // which showed a salary against an empty Earned column.
    const cells = tr.querySelectorAll('td.pr-money');
    if (cells.length === 4) {
      cells[0].innerHTML = prEarned(row) ? prRs(prEarned(row)) : '<span class="pr-dim">—</span>';
      cells[1].innerHTML = prMoneyCell(prOvertime(row), row.cw, 'pr-good', 'd');
      cells[2].innerHTML = prMoneyCell(prAbsentCut(row), row.a, 'pr-bad', 'd');
      cells[3].innerHTML = prMoneyCell(prHalfCut(row), row.hl, 'pr-bad', ' HL');
    }
    const sum = tr.querySelector('td.pr-sum');
    if (sum) sum.textContent = prTotalDays(row);
    const ctc = tr.querySelector('.pr-ctc');
    if (ctc) ctc.innerHTML = prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>';
  }
  const shown = prVisible();
  const paid = shown.filter(x => prNum(PR_TYPED.basic[x.id]) > 0 || prExtra(x) > 0);
  const amt = document.querySelector('#prResult .pr-total-amt');
  const lbl = document.querySelector('#prResult .pr-total-label');
  if (amt) amt.textContent = '₹' + prRs(paid.reduce((s, x) => s + prCtc(x), 0));
  if (lbl) lbl.textContent = `Total for ${paid.length}` +
    (shown.length !== PR_DATA.rows.length ? ' shown' : '') + ' with a salary';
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
  // A sheet that leaves the app is the one an accountant acts on, so extra pay
  // without a reason must not get that far.
  const missing = r.rows.filter(prNeedsReason);
  if (missing.length) {
    // Clear the filter first, or the rows being complained about may not even
    // be on screen.
    prClearFilter();
    prShowMissing();
    const box = document.querySelector('#prResult .pr-reason .pr-missing');
    if (box) box.focus();
    showToast(`Give a reason for the extra pay first: ${missing.map(m => m.name).join(', ')}`, 'error');
    return;
  }
  const q = s => /[",\n]/.test(String(s)) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s);
  const lines = [['Employee Name', 'Department', 'P', 'PL', 'WO', 'Bonus', 'TOTAL DAYS',
                  'WFH', 'WFH cut', 'PAYABLE DAYS', 'Basic Salary', 'Earned', 'Overtime',
                  'Absent', 'Half day', 'Advance', 'Extra Pay', 'Reason', 'Monthly CTC'].join(',')];
  const shown = prVisible();
  for (const row of shown) {
    lines.push([row.name, row.department, prP(row), row.pl, prNum(PR_TYPED.wo[row.id]),
      row.bonusDays || 0, prTotalDays(row), row.wfh, row.wfhCutDays || 0, prPayable(row),
      prNum(PR_TYPED.basic[row.id]) || '', prEarned(row) || '', prOvertime(row) || '',
      prAbsentCut(row) || '', prHalfCut(row) || '', prAdvance(row) || '',
      prExtra(row) || '', prReason(row), prCtc(row) || ''].map(q).join(','));
  }
  // The month and the divisor travel with the file: a CTC column means nothing
  // six months later without knowing what it was divided by.
  lines.push('');
  lines.push(q(`${prMonthName(r.month)} — ${r.daysInMonth} days, ${r.weekOff.total} week offs ` +
    `(every Sunday plus the last Saturday). Payable days = P + PL + WO + bonus - WFH cut. ` +
    `Monthly CTC = Basic / ${r.daysInMonth} x payable days + overtime + extra pay - absent - half day - advance.`));
  if (shown.length !== r.rows.length) {
    // A partial sheet must say so, or it reads as the whole payroll.
    lines.push(q(`Filtered: ${shown.length} of ${r.rows.length} employees` +
      (PR_FILTER.dept ? `, department "${PR_FILTER.dept}"` : '') +
      (PR_FILTER.q ? `, matching "${PR_FILTER.q}"` : '') +
      (PR_FILTER.show !== 'all' ? `, ${PR_SHOW[PR_FILTER.show][0].toLowerCase()}` : '') + '.'));
  }

  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Payroll Register ${prMonthName(r.month)}.csv`;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  showToast('CSV downloaded');
}
