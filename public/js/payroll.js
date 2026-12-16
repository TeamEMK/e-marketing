// ══════════════════════════════════════════════════════
// 🧾 PAYROLL REGISTER — one row per employee for a month, in the shape the
// accountant's sheet uses (backend/routes/salary.js, /api/salary/register).
//
// Five of the columns the server knows and fills: PL, A, HL, WFH, CW, all out
// of the same calculateSalary() the Salary Calculator page uses, so the two
// screens can never disagree about a person's month. WO is worked out from the
// calendar. P and Basic Salary the server cannot know, so they are typed here.
//
// Basic salaries used to be remembered in THIS BROWSER only (localStorage),
// never sent to the server -- which meant whatever one person typed on their
// own device was invisible everywhere else, including an admin using "View
// as" to check it (2026-12-16, the user's own report: "Rotan ji ne salary
// add ki, refresh karliya, unki id me jake dekh liya, fir bhi show nahi ho
// rahi hai" -- View as runs in the viewer's OWN browser, so a different
// browser's localStorage was never going to be there regardless of refresh
// or impersonation). Now one row per person on `users.basic_salary`
// (/api/salary/basic-salaries), via a small synchronous-read cache so every
// existing call site here and in salary.js that reads prLoadSalaries() as a
// plain function keeps working unchanged.
// ══════════════════════════════════════════════════════

let PR_DATA = null;                  // the last /register response
let PR_TYPED = { p: {}, wo: {}, basic: {}, payable: {}, extra: {}, reason: {}, advance: {}, advanceGiven: {}, advanceEmiPlan: {}, advanceReason: {} };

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
//
// prLoadSalaries() stays a PLAIN, SYNCHRONOUS function on purpose -- both
// this file and salary.js call it as one, in several places, without
// awaiting -- so it reads a cache instead of fetching: prFetchSalaries()
// below fills that cache and must be awaited once, by whichever page opens
// first, before relying on it.
let PR_SALARY_CACHE = {};
let PR_SALARY_READY = null;
async function prFetchSalaries() {
  if (!PR_SALARY_READY) PR_SALARY_READY = api('/api/salary/basic-salaries')
    .then(r => { PR_SALARY_CACHE = (r && !r.error) ? r : {}; return PR_SALARY_CACHE; })
    .catch(() => { PR_SALARY_CACHE = {}; return PR_SALARY_CACHE; });
  return PR_SALARY_READY;
}
function prLoadSalaries() { return PR_SALARY_CACHE; }
// Only the rows actually touched, not the whole cache -- sending everyone's
// figures back on every save would silently overwrite a more recent edit
// made in another tab or by someone else since this page's own cache was
// last filled.
async function prSaveSalaries(changed) {
  if (!changed || !Object.keys(changed).length) return;
  Object.assign(PR_SALARY_CACHE, changed);
  try { await api('/api/salary/basic-salaries', 'PUT', changed); }
  catch (e) { showToast('Could not save Basic Salary — try again', 'error'); }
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
  const extra = {}, reason = {}, advance = {}, advanceGiven = {}, advanceEmiPlan = {}, advanceReason = {};
  for (const id of Object.keys(m)) {
    extra[id] = m[id].amount; reason[id] = m[id].reason; advance[id] = m[id].advance;
    advanceGiven[id] = m[id].advanceGiven; advanceEmiPlan[id] = m[id].advanceEmiPlan;
    advanceReason[id] = m[id].advanceReason;
  }
  return { extra, reason, advance, advanceGiven, advanceEmiPlan, advanceReason };
}

// A single person's extra pay / advance for one month, read straight from
// localStorage. This is what lets the Salary Calculator and the salary slip
// show an amount entered on the Payroll Register, without either page
// depending on the other having been opened first in this session — PR_TYPED
// only exists once the Register itself has loaded; the key in localStorage
// does not.
//
// ⚠️ The EMI Plan's auto-fill is computed here too, not only read -- if an
// employee has an active plan and the Register is NOT opened for this month
// (the accountant went straight to the Salary Calculator instead), the
// deduction must still show correctly. The Register's own prApplyEmiPlans()
// does the same calculation and additionally WRITES it into PR_TYPED/
// localStorage so the grid has something to display and let someone override;
// this is the read-only fallback for whichever page gets there first.
function prExtraFor(userId, month) {
  const row = (prAllExtra()[month] || {})[userId];
  let advance = row ? prNum(row.advance) : 0;
  if (!advance) {
    const owed = prAdvanceBalanceAsOf(userId, prPrevMonth(month));
    const plan = owed > 0 ? prActiveEmiPlan(userId, month) : 0;
    if (plan) advance = Math.min(plan, owed);
  }
  return {
    amount: row ? prNum(row.amount) : 0,
    reason: row ? String(row.reason || '').trim() : '',
    advance,
    advanceGiven: row ? prNum(row.advanceGiven) : 0,
    advanceReason: row ? String(row.advanceReason || '').trim() : '',
  };
}
function prSaveExtra() {
  try {
    const all = prAllExtra();
    const m = {};
    const ids = new Set([...Object.keys(PR_TYPED.extra), ...Object.keys(PR_TYPED.advance), ...Object.keys(PR_TYPED.advanceGiven)]);
    for (const id of ids) {
      const amount = PR_TYPED.extra[id], reason = PR_TYPED.reason[id], advance = PR_TYPED.advance[id],
            advanceGiven = PR_TYPED.advanceGiven[id], advanceEmiPlan = PR_TYPED.advanceEmiPlan[id],
            advanceReason = PR_TYPED.advanceReason[id];
      if (prNum(amount) > 0 || prNum(advance) > 0 || prNum(advanceGiven) > 0 || prNum(advanceEmiPlan) > 0 ||
          String(reason || '').trim() || String(advanceReason || '').trim()) {
        m[id] = { amount, reason, advance, advanceGiven, advanceEmiPlan, advanceReason };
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
  const [r] = await Promise.all([
    api(`/api/salary/register?year=${Number(m[1])}&month=${Number(m[2])}`),
    prFetchSalaries(),
  ]);
  if (r.error) { out.innerHTML = `<div class="pr-warn">${prEsc(r.error)}</div>`; return; }

  PR_DATA = r;
  // Week off starts at the calendar's answer, P at blank, salary at whatever
  // was typed for that person last time. A copy, not the cache itself — this
  // gets mutated locally (Bulk-fill) before prSaveSalaries() ever runs.
  const kept = prLoadExtra(r.month);
  PR_TYPED = { p: {}, wo: {}, basic: { ...prLoadSalaries() }, payable: {},
               extra: kept.extra, reason: kept.reason, advance: kept.advance,
               advanceGiven: kept.advanceGiven, advanceEmiPlan: kept.advanceEmiPlan,
               advanceReason: kept.advanceReason };
  for (const row of r.rows) PR_TYPED.wo[row.id] = r.weekOff.total;
  prApplyEmiPlans(r);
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
//   P + PL + WO + bonus          =  TOTAL DAYS  =  PAYABLE DAYS
//   Basic ÷ days × payable
//     + overtime − WFH − absent − half day − advance + extra pay  =  CTC
//
// Overtime, WFH, absent and half day are never folded into the day totals --
// each gets its own day-count column (grouped together, before WFH) and its
// own rupee column further along, so none of them hide inside another one.
// `bonusDays` (an extra day for the free paid leave going unused) is the one
// day-count that DOES come from the server and DOES move TOTAL/PAYABLE DAYS,
// because it is policy rather than a count of anything on the sheet.
//
// The total still equals exactly the Salary Calculator's net (advance aside,
// which is new), and a test holds the two equal for every person in the month.
//
// Advance is the one figure with no source anywhere — a cash advance against
// this month's pay — so it is typed in like the salary.

const prTotalDays = row =>
  Math.round((prP(row) + row.pl + prNum(PR_TYPED.wo[row.id]) + (row.bonusDays || 0)) * 100) / 100;

// PWFH = how many of this person's WFH days fall inside the free quota (paid
// in full, no deduction) -- min(taken, free). Purely informational, shown
// beside PL because both are "free" categories in spirit, and NOT summed into
// TOTAL DAYS: a WFH day is a working day, already counted inside P (P is days
// in month minus week off minus paid leave, nothing else), so adding it again
// here would double-count it.
const prPaidWfh = row => Math.min(row.wfh, row.wfhFree || 0);

// PAYABLE DAYS = TOTAL DAYS. Kept as its own cell -- not merged into TOTAL
// DAYS -- because it is still an independent override point (a mid-month
// joiner, say, where neither P nor WO captures the real figure).
//
// ⚠️ WFH used to be subtracted here, which is why Vishal Jaga's WFH
// deduction never showed anywhere: it was folded silently into Earned via this
// cell, with no day-count column and no money column of its own (2026-12-09).
// Absent and half day were never subtracted here either, so WFH reducing
// payable while they did not was the one inconsistency. Fixed by giving WFH
// the same treatment as the other two: a day count (before this column, next
// to Absent/HL) and a WFH Amount money column (`prWfhCut`), both visible, with
// the deduction applied directly in `prCtc` instead of hidden inside Earned.
// Mathematically the net total is unchanged -- only where the WFH cost is
// SHOWN moved.
function prPayable(row) {
  if (PR_TYPED.payable[row.id] != null) return PR_TYPED.payable[row.id];
  return prTotalDays(row);
}
// Extra pay is a flat amount on top of the earned salary — a bonus, an
// incentive, an arrear. It is NOT per-day and is not touched by payable days.
const prExtra = row => prNum(PR_TYPED.extra[row.id]);
const prReason = row => String(PR_TYPED.reason[row.id] || '').trim();
// Money leaving the company with no reason written against it is the one thing
// this page must not let through quietly.
const prNeedsReason = row => prExtra(row) > 0 && !prReason(row);

// Advance has the same rule, with its own reason -- a cash advance and a flat
// extra pay against the same person in the same month are different things,
// and one reason field shared between them would overwrite whichever was
// typed second. The reason is tied to GIVING the advance, not to each
// month's EMI recovering it -- nobody re-explains a loan every time they
// repay a piece of it.
const prAdvanceReason = row => String(PR_TYPED.advanceReason[row.id] || '').trim();
const prAdvanceNeedsReason = row => prAdvanceGiven(row) > 0 && !prAdvanceReason(row);
const prAnyNeedsReason = row => prNeedsReason(row) || prAdvanceNeedsReason(row);

// The money half of the working. Every piece is a day count turned into rupees
// at the same per-day rate, so the columns can be read down and checked by hand.
const prRate = row => prNum(PR_TYPED.basic[row.id]) / PR_DATA.daysInMonth;
const prEarned = row => Math.round(prRate(row) * prPayable(row) * 100) / 100;
const prOvertime = row => Math.round(prRate(row) * row.cw * 100) / 100;
// Half a day's pay for each WFH day beyond the free one -- previously baked
// silently into Earned (via payable), so it never had a visible rupee figure
// of its own. That is why Vishal Jaga's WFH deduction did not show anywhere.
const prWfhCut = row => Math.round(prRate(row) * (row.wfhCutDays || 0) * 100) / 100;
const prAbsentCut = row => Math.round(prRate(row) * row.a * 100) / 100;
const prHalfCut = row => Math.round(prRate(row) * (row.halfDayCutDays || 0) * 100) / 100;
// Advance EMI is this month's recovery cut -- it reduces CTC, same as the old
// single Advance field always did. Advance Given is a new cash advance paid
// out THROUGH this same CTC the month it is given (the user's own call: the
// company hands it over as part of the same payment, not separately) -- it
// also adds to the running balance that EMIs then pay down afterward.
const prAdvance = row => prNum(PR_TYPED.advance[row.id]);
const prAdvanceGiven = row => prNum(PR_TYPED.advanceGiven[row.id]);
// Running total across every month on record for this person, not just the
// one on screen -- "how much is still owed" has to survive the page moving on
// to next month's register, or it is not a ledger, just another typed box.
function prAdvanceBalance(row) { return prAdvanceBalanceAsOf(row.id, PR_DATA.month); }

// Same math, but for any employee/month -- not just the Register's own
// currently-loaded month -- so the Salary Calculator and the printed slip can
// show the same running balance without needing the Register opened first.
// ⚠️ Walked chronologically, applying the SAME auto-fill-from-plan logic
// prExtraFor() uses for a month with no stored EMI of its own -- not just a
// flat sum of whatever happens to be saved. Without this, asking for the
// balance "as of" the very month an EMI was just auto-computed (but not yet
// written anywhere, because the Register was never opened for it) answered
// with the balance BEFORE that EMI, contradicting the EMI figure shown right
// next to it on the same screen.
function prAdvanceBalanceAsOf(userId, month) {
  const all = prAllExtra();
  const months = new Set(Object.keys(all));
  months.add(month); // this month may have no record yet and still owe one
  let balance = 0;
  for (const m of [...months].sort()) {
    if (m > month) continue;
    const rec = all[m] && all[m][userId];
    const given = rec ? prNum(rec.advanceGiven) : 0;
    let advance = rec ? prNum(rec.advance) : 0;
    if (!advance && balance > 0) {
      const plan = prActiveEmiPlan(userId, m);
      if (plan) advance = Math.min(plan, balance);
    }
    balance += given - advance;
  }
  return Math.round(balance * 100) / 100;
}

const prPrevMonth = ym => {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  const d = new Date(Number(m[1]), Number(m[2]) - 1 - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

// The EMI plan is set once, in the same month an advance is given -- carries
// forward on its own after that, the same way a basic salary does, so nobody
// has to re-type "1000 a month" every single month by hand. The ACTIVE plan is
// whichever one was set most recently at or before the month asked about: a
// person can take a second advance later and start a new plan, which then
// takes over.
function prActiveEmiPlan(userId, month) {
  const all = prAllExtra();
  let plan = 0, planMonth = '';
  for (const m of Object.keys(all)) {
    if (m > month) continue;
    const rec = all[m][userId];
    if (!rec || !prNum(rec.advanceEmiPlan)) continue;
    if (m >= planMonth) { plan = prNum(rec.advanceEmiPlan); planMonth = m; }
  }
  return plan;
}

// Pre-fills this month's Advance EMI from the active plan, for anyone who (a)
// has one, (b) still owes something as of last month, and (c) has not already
// had an EMI typed or auto-filled for this month -- an auto-fill is written
// into PR_TYPED/localStorage exactly like a typed one, so it never re-fires
// for a month already settled, and a person can always type over it. The last
// installment is capped at whatever is actually still owed, not the full
// plan amount, so nobody is auto-charged more than they owe.
function prApplyEmiPlans(r) {
  let changed = false;
  for (const row of r.rows) {
    if (PR_TYPED.advance[row.id] != null && PR_TYPED.advance[row.id] !== '') continue;
    const owed = prAdvanceBalanceAsOf(row.id, prPrevMonth(r.month));
    if (owed <= 0) continue;
    const plan = prActiveEmiPlan(row.id, r.month);
    if (!plan) continue;
    PR_TYPED.advance[row.id] = String(Math.min(plan, owed));
    changed = true;
  }
  if (changed) prSaveExtra();
}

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
  // No salary yet: the day count is the only thing there is to show, so it
  // stands in for the money (this is the case prMoneyCell exists for — see
  // the comment above). Once a salary is typed, show the rupee amount alone:
  // the day count has its own column now (CW Days / Absent Days / HL Days /
  // WFH), so repeating it here was clutter, not information.
  if (!amount) return `<span class="pr-days">${days}${unit}</span>`;
  return `<span class="${cls}">${prRs(amount)}</span>`;
}

// The month an advance is given is not a recovery month -- recovery starts
// the month after, from the EMI Plan. An empty, ordinary-looking box right
// there invites typing an EMI in twice (once implicitly via the plan, once by
// hand) the same month the plan was just set up. If a real value already
// exists for this month regardless (someone deliberately chose to also
// deduct something immediately), it still shows and is still editable --
// nothing already typed is ever hidden by this.
function prEmiCellHtml(row) {
  const hasValue = PR_TYPED.advance[row.id] != null && PR_TYPED.advance[row.id] !== '';
  if (prAdvanceGiven(row) > 0 && !hasValue) {
    return `<span class="pr-dim" title="Recovery starts next month, from the EMI Plan -- nothing to fill in here this month">starts next month</span>`;
  }
  return `<input class="pr-in" style="width:84px" value="${PR_TYPED.advance[row.id] == null ? '' : prEsc(PR_TYPED.advance[row.id])}"
     oninput="prType('advance',${row.id},this.value)" onfocus="this.select()">`;
}

function prCtc(row) {
  const basic = prNum(PR_TYPED.basic[row.id]);
  const extra = prExtra(row);
  const given = prAdvanceGiven(row);
  if (!basic && !extra && !given) return 0;
  // Rounded once, from the unrounded parts, for the reason the backend
  // documents: rounding each line first and adding those drifts by a paisa.
  const rate = prRate(row);
  // Advance Given is paid out THROUGH this same payment, not separately --
  // the user's own confirmation, since without it CTC would quietly under-pay
  // whoever just got an advance by exactly the advance amount. Advance EMI is
  // the opposite direction (recovering a past advance) and keeps subtracting.
  const exact = rate * prPayable(row) + rate * row.cw + extra + given
    - rate * (row.wfhCutDays || 0) - rate * row.a - rate * (row.halfDayCutDays || 0) - prAdvance(row);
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
  filled: ['Only rows with a salary', r => prNum(PR_TYPED.basic[r.id]) > 0 || prExtra(r) > 0 || prAdvanceGiven(r) > 0],
  blank: ['Only rows with no salary yet', r => !prNum(PR_TYPED.basic[r.id]) && !prExtra(r) && !prAdvanceGiven(r)],
  extra: ['Only rows with extra pay', r => prExtra(r) > 0],
  noreason: ['Only extra pay or advance with no reason', prAnyNeedsReason],
};

// What each sortable column holds, so sorting reads the SHOWN value rather
// than the raw record — a typed P or payable must sort by what is on screen.
const PR_COL = {
  name: r => r.name.toLowerCase(), dept: r => (r.department || '').toLowerCase(),
  p: prP, pl: r => r.pl, pwfh: prPaidWfh, wo: r => prNum(PR_TYPED.wo[r.id]), bonus: r => r.bonusDays || 0,
  total: prTotalDays,
  // Day-count columns (OT/Absent/HL/WFH, shown before Payable) sort by the
  // raw count; their money siblings further along sort by the rupee amount.
  cwdays: r => r.cw, adays: r => r.a, hldays: r => r.hl, wfh: r => r.wfhExcess,
  payable: prPayable, basic: r => prNum(PR_TYPED.basic[r.id]), earned: prEarned,
  cw: prOvertime, wfhamt: prWfhCut, a: prAbsentCut, hl: prHalfCut,
  advance: prAdvance, advanceGiven: prAdvanceGiven, advanceEmiPlan: r => prNum(PR_TYPED.advanceEmiPlan[r.id]),
  advanceBalance: prAdvanceBalance, extra: prExtra, ctc: prCtc,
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

  // Same rule as Extra Pay's reason box, its own field -- an advance and a
  // flat extra pay against the same person in the same month must not share
  // one box, or typing the second overwrites the first.
  const advanceReasonCell = row => `<input class="pr-in pr-in-text${prAdvanceNeedsReason(row) ? ' pr-missing' : ''}"
       placeholder="${prAdvanceGiven(row) > 0 ? 'Reason required' : '—'}"
       title="${prAdvanceGiven(row) > 0 ? 'Say why this advance was given' : 'Only needed when an advance is given'}"
       value="${prEsc(PR_TYPED.advanceReason[row.id] || '')}"
       oninput="prType('advanceReason',${row.id},this.value)">`;

  const balanceCell = row => {
    const bal = prAdvanceBalance(row);
    return bal > 0 ? `<span class="pr-bad">${prRs(bal)}</span>` : bal < 0
      ? `<span class="pr-good">${prRs(bal)}</span>` : '<span class="pr-dim">—</span>';
  };

  const shown = prVisible();
  const body = shown.map(row => {
    const flag = row.needsAnswer
      ? ` <span class="pr-flag" title="${row.needsAnswer} record(s) on this person could not be read — see the Salary Calculator">!</span>` : '';
    const hl = row.hl ? `<span class="pr-hl" title="Half a day's pay each — counted as a present day in P, then half taken off">${row.hl}</span>` : '0';
    // Keyed by person, not by position: once rows can be filtered and sorted,
    // the row a typed cell belongs to can no longer be found by its index.
    const money = prMoneyCell;
    // Day-count columns (OT, Absent, HL, WFH) sit together, all before the
    // money columns, so a day count is never found only inside a money cell
    // (2026-12-09: that is why Vishal Jaga's WFH deduction had no figure
    // anywhere -- it had no column of its own, day OR money).
    return `<tr data-id="${row.id}">
      <td class="pr-name">${prEsc(row.name)}${flag}<span class="pr-dept">${prEsc(row.department)}</span></td>

      <td class="pr-c">${cell('p', row, prP(row), '52px')}</td>
      <td class="pr-c">${row.pl}</td>
      <td class="pr-c">${prPaidWfh(row)}</td>
      <td class="pr-c">${cell('wo', row, PR_TYPED.wo[row.id], '52px')}</td>
      <td class="pr-c">${row.bonusDays ? `<span class="pr-good">+${row.bonusDays}</span>` : '0'}</td>
      <td class="pr-c pr-sum">${prTotalDays(row)}</td>

      <td class="pr-c${row.cw ? ' pr-good' : ''}">${row.cw}</td>
      <td class="pr-c${row.a ? ' pr-bad' : ''}">${row.a}</td>
      <td class="pr-c">${hl}</td>
      <td class="pr-c" title="${row.wfh} WFH day(s) taken in all: ${prPaidWfh(row)} free (PWFH) + ${row.wfhExcess} chargeable (shown here) -- see WFH Amount">${row.wfhExcess}</td>
      <td class="pr-c pr-pay">${cell('payable', row, prPayable(row), '62px')}</td>

      <td class="pr-c pr-basic-ro" title="Set through Bulk-fill Basic Salary -- click to open it" onclick="prBulkSalaryOpen()">${
        prNum(PR_TYPED.basic[row.id]) ? prRs(PR_TYPED.basic[row.id]) : '<span class="pr-dim">—</span>'}</td>
      <td class="pr-c pr-money" title="Basic ÷ ${r.daysInMonth} × ${prPayable(row)} payable days">${
        prEarned(row) ? prRs(prEarned(row)) : '<span class="pr-dim">—</span>'}</td>
      <td class="pr-c pr-money" title="${row.cw} day(s) of approved extra working">${money(prOvertime(row), row.cw, 'pr-good', 'd')}</td>
      <td class="pr-c pr-money" title="${row.wfhExcess} WFH day(s) beyond the free one, half a day's pay each">${money(prWfhCut(row), row.wfhExcess, 'pr-bad', 'd')}</td>
      <td class="pr-c pr-money" title="${row.a} absent day(s), a full day's pay each">${money(prAbsentCut(row), row.a, 'pr-bad', 'd')}</td>
      <td class="pr-c pr-money" title="${row.hl} half day(s), half a day's pay each">${money(prHalfCut(row), row.hl, 'pr-bad', ' HL')}</td>
      <td class="pr-c">${cell('advanceGiven', row, PR_TYPED.advanceGiven[row.id], '84px')}</td>
      <td class="pr-c">${cell('advanceEmiPlan', row, PR_TYPED.advanceEmiPlan[row.id], '74px')}</td>
      <td class="pr-c pr-advance-emi">${prEmiCellHtml(row)}</td>
      <td class="pr-c pr-advance-balance">${balanceCell(row)}</td>
      <td class="pr-c pr-advance-reason">${advanceReasonCell(row)}</td>
      <td class="pr-c">${cell('extra', row, PR_TYPED.extra[row.id], '84px')}</td>
      <td class="pr-c pr-reason">${reasonCell(row)}</td>
      <td class="pr-c pr-ctc">${prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>'}</td>
    </tr>`;
  }).join('');

  // The total follows what is on screen, and its label says so — a department
  // filter is usually a question about that department's wage bill.
  const paid = shown.filter(x => prNum(PR_TYPED.basic[x.id]) > 0 || prExtra(x) > 0 || prAdvanceGiven(x) > 0);
  const total = paid.reduce((s, x) => s + prCtc(x), 0);
  // The missing-reason check deliberately covers EVERY row, filtered out or
  // not: payroll is one document, and a problem must not be hideable behind a
  // filter.
  const missing = r.rows.filter(prAnyNeedsReason);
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
          <strong>P</strong> is worked out as days in month − WO − PL; type over it to change it. <strong>Basic Salary</strong> is set through <strong>Bulk-fill Basic Salary</strong> below (click a value to open it), not typed in here. <strong>Advance</strong> is yours to fill.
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
        <th colspan="5">Days earned  ( + )</th>
        <th rowspan="2" class="pr-sum pr-sortable" title="P + PL + WO + bonus. Click to sort." onclick="prSort('total')">TOTAL<br>DAYS</th>
        <th colspan="4">Other days</th>
        <th rowspan="2" class="pr-pay pr-sortable" title="Same as TOTAL DAYS by default -- WFH no longer reduces it, see WFH Amount. Overridable on its own. Click to sort." onclick="prSort('payable')">PAYABLE<br>DAYS</th>
        <th colspan="3">Money earned  ( + )</th>
        <th colspan="8">Money deducted  ( − )</th>
        <th colspan="2">Extra pay  ( + )</th>
        <th rowspan="2" class="pr-ctc pr-sortable" title="Earned + CW + extra pay + advance given − WFH − absent − half day − advance EMI. Click to sort." onclick="prSort('ctc')">MONTHLY<br>CTC</th>
      </tr>
      <tr>
        ${th('name', 'Employee Name', 'Click to sort by name')}
        ${th('p', 'P', 'Days present = days in month − WO − PL. Absent days are deducted further along, not taken out here. Type over it to change it.')}
        ${th('pl', 'PL', 'Paid leave taken — one a month is free. Click to sort.')}
        ${th('pwfh', 'PWFH', 'Work-from-home days inside the free quota — paid in full, no deduction. Informational: already counted inside P, not added again here. Click to sort.')}
        ${th('wo', 'WO', 'Week off — every Sunday plus the last Saturday. Click to sort.')}
        ${th('bonus', 'Bonus', 'One extra day when the free paid leave went unused. Click to sort.')}
        ${th('cwdays', 'CW Days', 'Compensatory work — days of approved extra working. Click to sort.')}
        ${th('adays', 'Absent Days', 'Full-day leave beyond the free one. Click to sort.')}
        ${th('hldays', 'HL Days', 'Half day leave taken. Click to sort.')}
        ${th('wfh', 'WFH', 'Chargeable WFH days -- beyond the free quota (see PWFH). PWFH + WFH = total WFH taken. Each one costs half a day, under WFH Amount. Click to sort.')}
        ${th('basic', 'Basic Salary', 'The monthly salary -- read-only here, click a value or use Bulk-fill Basic Salary below to set it. Click the column header to sort.')}
        ${th('earned', 'Earned', 'Basic ÷ days in month × payable days. Click to sort.')}
        ${th('cw', 'CW Amount', 'Compensatory work pay. Under 3 hours on a date earns nothing, 3–6 hours is half a day, above 6 hours a full day. Click to sort.')}
        ${th('wfhamt', 'WFH Amount', 'Half a day\'s pay for each WFH day beyond the free one. Click to sort.')}
        ${th('a', 'Absent Amount', 'A full day\'s pay for each absent day. Click to sort.')}
        ${th('hl', 'HL Amount', 'Half a day\'s pay for each half day. Click to sort.')}
        ${th('advanceGiven', 'Advance Given', 'A new cash advance, paid out through this same CTC this month -- also adds to the running balance below. Type it in. Click to sort.')}
        ${th('advanceEmiPlan', 'EMI Plan', 'How much to auto-deduct each month until the balance is paid off. Set it once, in the month a new advance is given -- it then fills Advance EMI by itself every month after, capped at whatever is still owed. Click to sort.')}
        ${th('advance', 'Advance EMI', 'This month\'s recovery cut against an advance already given -- auto-filled from the EMI Plan when there is one, reduces CTC. Blank, not typeable, in the same month a new advance is given -- recovery starts the month after. Type over it any later month you want a different amount. Click to sort.')}
        ${th('advanceBalance', 'Advance Balance', 'Running total: everything given so far minus everything recovered (EMI) so far. Click to sort.')}
        <th title="Required whenever a new advance is given">Advance Reason</th>
        ${th('extra', 'Extra Pay', 'A flat amount on top — a bonus, an incentive, an arrear. Not per day. Click to sort.')}
        <th title="Required whenever there is extra pay">Reason</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>${shown.length ? '' : '<div class="pr-empty">Nothing matches that filter.</div>'}</div>

    <div class="pr-note" style="margin-top:12px">
      <strong>The sheet reads left to right as a working.</strong>
      <br><strong>Days:</strong> P + PL + WO + bonus = <strong>TOTAL DAYS</strong>, which is also
      <strong>PAYABLE DAYS</strong> unless you override it on its own.
      P is ${r.daysInMonth} − WO − PL; CW, WFH, absent and half day are never
      taken out of these day counts — each shows its own day count here, and its own
      rupee figure further along, so none of it hides inside another column. One paid
      leave a month is free, and not taking it pays the bonus day.
      <br><strong>Money:</strong> Basic ÷ ${r.daysInMonth} × payable days = <strong>Earned</strong>,
      then + CW + extra pay + <strong>advance given</strong> − WFH − absent − half day − <strong>advance EMI</strong>
      = <strong>Monthly CTC</strong>. CW (compensatory work, i.e. extra working): under 3 hours on a date earns nothing,
      3 to 6 hours is half a day, above 6 hours a full day. One WFH day a month is free; each one beyond that
      costs half a day. A half day costs half a day's pay.
      <br><strong>Advance:</strong> fill it in ONCE, the month it is given — Advance Given (cash paid out THROUGH this
      same CTC, the month it is given) and <strong>EMI Plan</strong> (how much to auto-deduct every
      month after that) together. From the very next month, <strong>Advance EMI</strong> fills itself in on its own
      (capped at whatever is still owed) — nothing to type, ever, unless you want a different amount that month.
      That is also why Advance EMI has no box at all in the SAME month an advance is given: recovery starts the
      month after, not immediately, so there is nothing to fill in there yet. Advance EMI is the only one of the
      three that actually reduces CTC. <strong>Advance Balance</strong>
      is the running total (everything given, minus everything recovered) across every month on record for that
      person, so it keeps meaning after the register moves on to the next month.
      <br>These are the same rules the Salary Calculator applies, and the two pages agree
      person by person. P, WO and payable can be typed over. Extra pay and a new advance each need
      their own reason before the CSV will download. Basic salaries stay in this browser and carry to the
      next month; extra pay, advance given and EMI are entered against the month they happen in, but the
      Advance Balance is worked out from every month typed so far. Nothing here
      is ever sent to the server.
    </div>

    <div class="pr-note pr-legend">
      <strong>Column key:</strong>
      P = Present &nbsp;·&nbsp; PL = Paid Leave &nbsp;·&nbsp;
      PWFH = Paid WFH (free quota) &nbsp;·&nbsp;
      WO = Week Off &nbsp;·&nbsp;
      Bonus = unused paid leave, paid as an extra day &nbsp;·&nbsp;
      CW = Compensatory Work (approved extra working) &nbsp;·&nbsp; HL = Half Day Leave &nbsp;·&nbsp;
      WFH = chargeable Work From Home, beyond the free quota &nbsp;·&nbsp; CTC = Cost to Company (the net payable).
      <br><strong>PWFH + WFH = total WFH taken</strong> (the same way PL + Absent = total full-day leave taken) —
      one column for the free/paid part, one for the part that costs money.
    </div>

    <div id="prMissing" class="pr-warn" style="display:${missing.length ? 'block' : 'none'}">
      <strong><span id="prMissingN">${missing.length}</span> row(s) have extra pay or an advance with no reason.</strong>
      Write why the money is being paid or taken. The CSV will not download until every one has a reason.
      <div id="prMissingWho" class="pr-note">${missing.map(m => prEsc(m.name)).join(', ')}</div>
    </div>

    <div class="pr-actions">
      <button class="btn-secondary" onclick="prBulkSalaryOpen()">📋 Bulk-fill Basic Salary</button>
      <button class="btn-secondary" onclick="prGiveAdvanceOpen()">💰 Give an Advance</button>
      <button class="btn-secondary" onclick="prClearSalaries()">Clear saved salaries</button>
      <button class="btn-primary" onclick="prExport()">⬇ Download as CSV</button>
    </div>`;
}

// Typing each employee's Basic Salary one box at a time is fine for a handful
// of edits, but filling it in for everyone every month is the common case.
// A real number box per employee -- not a shared textarea pretending to be a
// spreadsheet -- so each field is unmistakably its own, tied to that one
// person by its own data-id, with nothing to match by name and so nothing
// that can land on the wrong employee.
function prBulkSalaryOpen() {
  prBulkSalaryClose();
  const rows = PR_DATA.rows.slice().sort((a, b) => a.name.localeCompare(b.name));
  const rowsHtml = rows.map(r => `
    <div style="display:flex;align-items:center;gap:12px;padding:7px 4px;border-bottom:1px solid #f1f5f9">
      <div style="flex:1;font-size:13px;color:#0f172a">${prEsc(r.name)}<span style="color:#94a3b8;font-size:11px;margin-left:6px">${prEsc(r.department || '')}</span></div>
      <input type="text" inputmode="numeric" autocomplete="off" class="pr-bulk-in" data-id="${r.id}"
        value="${PR_TYPED.basic[r.id] ? prEsc(PR_TYPED.basic[r.id]) : ''}" placeholder="—"
        oninput="this.value=this.value.replace(/[^0-9]/g,'')"
        onpaste="prBulkSalaryPaste(event)"
        style="width:110px;box-sizing:border-box;border:1.5px solid #e2e8f0;border-radius:8px;padding:6px 8px;font-size:13px;text-align:right;outline:none">
    </div>`).join('');
  const o = document.createElement('div');
  o.id = 'prBulkOverlay';
  o.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:999;display:flex;align-items:center;justify-content:center');
  o.innerHTML =
    '<div style="background:#fff;border-radius:16px;padding:22px;width:min(520px,96vw);max-height:90vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.22)">' +
      '<div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:14px">' +
        '<div style="flex:1">' +
          '<div style="font-size:16px;font-weight:700;color:#0f172a">Bulk-fill Basic Salary</div>' +
          '<div style="font-size:12px;color:#64748b;margin-top:2px">Every employee has their own box, already showing whatever salary is on record. Type a number in each, or paste a column of numbers into the first one to fill the rest in order.</div>' +
        '</div>' +
        '<button type="button" onclick="prBulkSalaryClose()" style="background:#f1f5f9;border:0;border-radius:8px;width:32px;height:32px;font-size:16px;cursor:pointer;color:#475569;flex-shrink:0">&times;</button>' +
      '</div>' +
      `<div style="overflow:auto;max-height:55vh;border:1.5px solid #e2e8f0;border-radius:10px;padding:4px 10px">${rowsHtml}</div>` +
      '<div id="prBulkHint" style="font-size:12px;color:#64748b;margin-top:8px"></div>' +
      '<div style="display:flex;gap:10px;justify-content:flex-end;align-items:center;margin-top:14px;border-top:1px solid #f1f5f9;padding-top:12px">' +
        '<button type="button" class="btn-secondary" onclick="prBulkSalaryClose()">Cancel</button>' +
        '<button type="button" class="btn-primary" onclick="prBulkSalaryApply()">Apply</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(o);
  setTimeout(function () { const t = document.querySelector('#prBulkOverlay .pr-bulk-in'); if (t) t.focus(); }, 50);
}

function prBulkSalaryClose() {
  const o = document.getElementById('prBulkOverlay');
  if (o) o.remove();
}

// Pasting a whole column from Excel into any one box fills that box and every
// one below it, in the order the list is already showing -- the familiar
// spreadsheet paste-down, without needing to match anything by name since
// each box already belongs to a specific person.
function prBulkSalaryPaste(e) {
  const text = (e.clipboardData || window.clipboardData).getData('text');
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length <= 1) return; // a single value: let the normal paste happen
  e.preventDefault();
  const inputs = Array.from(document.querySelectorAll('#prBulkOverlay .pr-bulk-in'));
  const startIdx = inputs.indexOf(e.target);
  if (startIdx < 0) return;
  lines.forEach((line, i) => {
    const input = inputs[startIdx + i];
    if (!input) return;
    // Tolerate a Name<TAB>Salary paste too -- take whichever column is last,
    // and strip anything that is not a digit, the same rule a typed keystroke
    // already follows.
    const cells = line.split('\t');
    input.value = cells[cells.length - 1].trim().replace(/[^0-9]/g, '');
  });
}

function prBulkSalaryApply() {
  const inputs = Array.from(document.querySelectorAll('#prBulkOverlay .pr-bulk-in'));
  const changed = {};
  for (const input of inputs) {
    const raw = input.value.trim();
    // A box left blank is a person meant to stay untouched (a mid-month
    // joiner, someone not ready yet) -- not zeroed out just for being blank.
    if (!raw) continue;
    const id = Number(input.dataset.id);
    const amt = prNum(raw);
    PR_TYPED.basic[id] = amt;
    changed[id] = amt;
  }
  const applied = Object.keys(changed).length;

  if (!applied) {
    const hint = document.getElementById('prBulkHint');
    if (hint) hint.textContent = 'Nothing to apply — fill in at least one salary first.';
    return;
  }

  // Not awaited: the modal closing and the table updating read from PR_TYPED,
  // already set above, so there is no reason to make someone wait on the
  // network for what looks instant — prSaveSalaries() itself toasts if the
  // save actually fails.
  prSaveSalaries(changed);
  prBulkSalaryClose();
  prRender();
  showToast(`Filled Basic Salary for ${applied} employee(s).`);
}

// A single, one-time action for the whole thing an advance actually is: pick
// a person, say how much and how much a month, give a reason, done -- the
// same Advance Given / EMI Plan / Advance Reason fields the grid's own
// columns use, just reached through one clear door instead of three columns
// found by scrolling a wide table. The grid columns stay fully editable too
// (this is a convenience, not the only way in), the same relationship
// Bulk-fill Basic Salary has with the read-only Basic Salary cell.
function prGiveAdvanceOpen() {
  prGiveAdvanceClose();
  const rows = PR_DATA.rows.slice().sort((a, b) => a.name.localeCompare(b.name));
  const options = rows.map(r => `<option value="${r.id}">${prEsc(r.name)}${r.department ? ' — ' + prEsc(r.department) : ''}</option>`).join('');
  const o = document.createElement('div');
  o.id = 'prGiveAdvanceOverlay';
  o.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:999;display:flex;align-items:center;justify-content:center');
  o.innerHTML =
    '<div style="background:#fff;border-radius:16px;padding:22px;width:min(440px,96vw);box-shadow:0 16px 48px rgba(0,0,0,.22)">' +
      '<div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:14px">' +
        '<div style="flex:1">' +
          '<div style="font-size:16px;font-weight:700;color:#0f172a">Give an Advance</div>' +
          `<div style="font-size:12px;color:#64748b;margin-top:2px">For ${prEsc(prMonthName(PR_DATA.month))}. Added to this month's CTC, paid out through the same payment. From next month, the EMI cuts itself from their pay on its own -- nothing more to fill in.</div>` +
        '</div>' +
        '<button type="button" onclick="prGiveAdvanceClose()" style="background:#f1f5f9;border:0;border-radius:8px;width:32px;height:32px;font-size:16px;cursor:pointer;color:#475569;flex-shrink:0">&times;</button>' +
      '</div>' +
      '<label style="display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:4px">Employee</label>' +
      `<select id="prGaEmp" style="width:100%;box-sizing:border-box;border:1.5px solid #e2e8f0;border-radius:8px;padding:8px;font-size:13px;margin-bottom:12px">${options}</select>` +
      '<label style="display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:4px">Advance amount (given this month)</label>' +
      '<input id="prGaGiven" type="text" inputmode="numeric" autocomplete="off" placeholder="e.g. 5000" oninput="this.value=this.value.replace(/[^0-9]/g,\'\')" ' +
        'style="width:100%;box-sizing:border-box;border:1.5px solid #e2e8f0;border-radius:8px;padding:8px;font-size:13px;margin-bottom:12px">' +
      '<label style="display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:4px">EMI per month (auto-deducted from next month)</label>' +
      '<input id="prGaPlan" type="text" inputmode="numeric" autocomplete="off" placeholder="e.g. 1000" oninput="this.value=this.value.replace(/[^0-9]/g,\'\')" ' +
        'style="width:100%;box-sizing:border-box;border:1.5px solid #e2e8f0;border-radius:8px;padding:8px;font-size:13px;margin-bottom:12px">' +
      '<label style="display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:4px">Reason</label>' +
      '<input id="prGaReason" type="text" placeholder="e.g. Medical emergency" ' +
        'style="width:100%;box-sizing:border-box;border:1.5px solid #e2e8f0;border-radius:8px;padding:8px;font-size:13px">' +
      '<div id="prGaHint" style="font-size:12px;color:#dc2626;margin-top:8px"></div>' +
      '<div style="display:flex;gap:10px;justify-content:flex-end;align-items:center;margin-top:14px;border-top:1px solid #f1f5f9;padding-top:12px">' +
        '<button type="button" class="btn-secondary" onclick="prGiveAdvanceClose()">Cancel</button>' +
        '<button type="button" class="btn-primary" onclick="prGiveAdvanceSave()">Give Advance</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(o);
  setTimeout(function () { const e = document.getElementById('prGaEmp'); if (e) e.focus(); }, 50);
}

function prGiveAdvanceClose() {
  const o = document.getElementById('prGiveAdvanceOverlay');
  if (o) o.remove();
}

function prGiveAdvanceSave() {
  const id = Number(document.getElementById('prGaEmp').value);
  const given = prNum(document.getElementById('prGaGiven').value);
  const plan = prNum(document.getElementById('prGaPlan').value);
  const reason = document.getElementById('prGaReason').value.trim();
  const hint = document.getElementById('prGaHint');
  if (!given) { hint.textContent = 'Enter how much was given.'; return; }
  if (!reason) { hint.textContent = 'Say why the advance was given.'; return; }
  const row = PR_DATA.rows.find(r => r.id === id);
  PR_TYPED.advanceGiven[id] = String(given);
  PR_TYPED.advanceEmiPlan[id] = plan ? String(plan) : '';
  PR_TYPED.advanceReason[id] = reason;
  prSaveExtra();
  prGiveAdvanceClose();
  prRender();
  showToast(plan
    ? `Added ₹${prRs(given)} to ${row.name}'s CTC this month -- ₹${prRs(plan)}/month will cut itself starting next month.`
    : `Added ₹${prRs(given)} to ${row.name}'s CTC this month. No EMI Plan set -- type Advance EMI by hand whichever month you want to recover it.`);
}

// Keep the banner in step while someone types, without redrawing the table.
function prShowMissing() {
  const missing = PR_DATA.rows.filter(prAnyNeedsReason);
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
  // Dead in practice -- the grid's own Basic Salary cell is read-only text
  // (Bulk-fill is the only way in, prBulkSalaryApply() above) -- kept correct
  // anyway rather than left calling the old no-arg prSaveSalaries().
  if (kind === 'basic') prSaveSalaries({ [id]: prNum(value) });
  if (kind === 'extra' || kind === 'reason' || kind === 'advance' || kind === 'advanceGiven' ||
      kind === 'advanceEmiPlan' || kind === 'advanceReason') prSaveExtra();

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
    if (kind === 'advanceGiven' || kind === 'advanceReason') {
      const box = tr.querySelector('.pr-advance-reason .pr-in');
      if (box) {
        box.classList.toggle('pr-missing', prAdvanceNeedsReason(row));
        box.placeholder = prAdvanceGiven(row) > 0 ? 'Reason required' : '—';
      }
      prShowMissing();
    }
    // Typing a new Given amount is what turns this month into "a giving
    // month" (or stops being one, if cleared back to blank) -- the EMI cell
    // has to swap between the placeholder and a real box immediately, not
    // only after the next full redraw.
    if (kind === 'advanceGiven') {
      const emiTd = tr.querySelector('.pr-advance-emi');
      if (emiTd) emiTd.innerHTML = prEmiCellHtml(row);
    }
    // Both sides of the ledger move the balance, so either one typed has to
    // redraw it -- not just the side that happened to change.
    if (kind === 'advance' || kind === 'advanceGiven') {
      const bal = tr.querySelector('.pr-advance-balance');
      if (bal) {
        const b = prAdvanceBalance(row);
        bal.innerHTML = b > 0 ? `<span class="pr-bad">${prRs(b)}</span>` : b < 0
          ? `<span class="pr-good">${prRs(b)}</span>` : '<span class="pr-dim">—</span>';
      }
    }
    // Every money cell is the per-day rate times a day count, so typing a
    // salary — or anything that moves payable days — changes all of them, not
    // just the total. They used to be left stale until the next full redraw,
    // which showed a salary against an empty Earned column.
    const cells = tr.querySelectorAll('td.pr-money');
    if (cells.length === 5) {
      cells[0].innerHTML = prEarned(row) ? prRs(prEarned(row)) : '<span class="pr-dim">—</span>';
      cells[1].innerHTML = prMoneyCell(prOvertime(row), row.cw, 'pr-good', 'd');
      cells[2].innerHTML = prMoneyCell(prWfhCut(row), row.wfhExcess, 'pr-bad', 'd');
      cells[3].innerHTML = prMoneyCell(prAbsentCut(row), row.a, 'pr-bad', 'd');
      cells[4].innerHTML = prMoneyCell(prHalfCut(row), row.hl, 'pr-bad', ' HL');
    }
    const sum = tr.querySelector('td.pr-sum');
    if (sum) sum.textContent = prTotalDays(row);
    const ctc = tr.querySelector('.pr-ctc');
    if (ctc) ctc.innerHTML = prCtc(row) ? prRs(prCtc(row)) : '<span class="pr-dim">—</span>';
  }
  const shown = prVisible();
  const paid = shown.filter(x => prNum(PR_TYPED.basic[x.id]) > 0 || prExtra(x) > 0 || prAdvanceGiven(x) > 0);
  const amt = document.querySelector('#prResult .pr-total-amt');
  const lbl = document.querySelector('#prResult .pr-total-label');
  if (amt) amt.textContent = '₹' + prRs(paid.reduce((s, x) => s + prCtc(x), 0));
  if (lbl) lbl.textContent = `Total for ${paid.length}` +
    (shown.length !== PR_DATA.rows.length ? ' shown' : '') + ' with a salary';
}

// Used to mean "in this browser"; a Basic Salary now lives on the server, so
// this clears it for EVERYONE, not just this screen -- the confirm wording
// says so plainly rather than quietly changing what a familiar button does.
async function prClearSalaries() {
  if (!confirm('This clears Basic Salary for EVERY employee, for everyone who opens Payroll Register or Salary Calculator — not just in this browser. Continue?')) return;
  PR_TYPED.basic = {};
  PR_SALARY_CACHE = {};
  try {
    const r = await api('/api/salary/basic-salaries', 'DELETE');
    if (r && r.error) { showToast(r.error, 'error'); return; }
  } catch (e) { showToast('Could not clear — try again', 'error'); return; }
  prRender();
  showToast('Basic Salary cleared for everyone');
}

function prExport() {
  const r = PR_DATA;
  // A sheet that leaves the app is the one an accountant acts on, so extra pay
  // or an advance without a reason must not get that far.
  const missing = r.rows.filter(prAnyNeedsReason);
  if (missing.length) {
    // Clear the filter first, or the rows being complained about may not even
    // be on screen.
    prClearFilter();
    prShowMissing();
    const box = document.querySelector('#prResult .pr-advance-reason .pr-missing, #prResult .pr-reason .pr-missing');
    if (box) box.focus();
    showToast(`Give a reason for the extra pay or advance first: ${missing.map(m => m.name).join(', ')}`, 'error');
    return;
  }
  const q = s => /[",\n]/.test(String(s)) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s);
  const lines = [['Employee Name', 'Department', 'P', 'PL', 'PWFH', 'WO', 'Bonus', 'TOTAL DAYS',
                  'CW Days', 'Absent Days', 'HL Days', 'WFH', 'PAYABLE DAYS',
                  'Basic Salary', 'Earned', 'CW Amount', 'WFH Amount', 'Absent Amount',
                  'HL Amount', 'Advance Given', 'EMI Plan', 'Advance EMI', 'Advance Balance', 'Advance Reason',
                  'Extra Pay', 'Reason', 'Monthly CTC'].join(',')];
  const shown = prVisible();
  for (const row of shown) {
    lines.push([row.name, row.department, prP(row), row.pl, prPaidWfh(row), prNum(PR_TYPED.wo[row.id]),
      row.bonusDays || 0, prTotalDays(row), row.cw, row.a, row.hl, row.wfhExcess, prPayable(row),
      prNum(PR_TYPED.basic[row.id]) || '', prEarned(row) || '', prOvertime(row) || '',
      prWfhCut(row) || '', prAbsentCut(row) || '', prHalfCut(row) || '', prAdvanceGiven(row) || '',
      prNum(PR_TYPED.advanceEmiPlan[row.id]) || '', prAdvance(row) || '', prAdvanceBalance(row) || '',
      prAdvanceReason(row), prExtra(row) || '', prReason(row), prCtc(row) || ''].map(q).join(','));
  }
  // The month and the divisor travel with the file: a CTC column means nothing
  // six months later without knowing what it was divided by.
  lines.push('');
  lines.push(q(`${prMonthName(r.month)} — ${r.daysInMonth} days, ${r.weekOff.total} week offs ` +
    `(every Sunday plus the last Saturday). Payable days = P + PL + WO + bonus (same as TOTAL DAYS). ` +
    `Monthly CTC = Basic / ${r.daysInMonth} x payable days + overtime + extra pay + advance given - WFH - absent - half day - advance EMI. ` +
    `Advance Given is paid out through this same CTC the month it is given, and also adds to the balance that future EMIs pay down.`));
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
