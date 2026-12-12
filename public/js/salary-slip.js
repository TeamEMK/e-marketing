// ══════════════════════════════════════════════════════
// 🧾 SALARY SLIP — a printable payslip built from whatever the Salary
// Calculator last worked out (SAL_LAST in salary.js).
//
// There is no PDF library here on purpose. The slip is laid out as HTML and
// handed to the browser's own print dialog, where "Save as PDF" is a
// destination on every desktop browser and "Print → PDF" on phones. That keeps
// the fonts, the rupee sign and the page breaks the browser's problem rather
// than a canvas renderer's, and adds nothing to the page's weight.
//
// Everything else on the page is hidden while printing by the @media print
// block in app.html; the slip itself is the only thing left standing.
//
// Design (2026-12-09): replaced with the richer dated-working layout the user
// supplied, with one change -- the logo is its own file (/img/salary-slip-logo.png,
// the wordmark the user gave us for this slip) kept separate from
// /emarketing-logo.png, which is the app's favicon/PWA icon/sidebar brand and
// used in several other places; overwriting it would have changed all of those
// too. And nothing on the slip is invented: there is no "Designation"/job-title
// column anywhere in the ERP, so none is shown, rather than guessing one.
// ══════════════════════════════════════════════════════

const SLIP_COMPANY = {
  name: 'e-Marketing.io',
  unit: '(A Unit of Jai Marketing)',
  address: '8/10, Shaheed Amit Bhardwaj Marg, Sector 8, Malviya Nagar,<br>Jaipur, Rajasthan – 307017 (India)',
  phone: '+91-9602694444',
  email: 'abhishek@e-marketing.io',
  web: 'www.e-marketing.io',
  logo: '/img/salary-slip-logo.png',
};

// Rupees in words, Indian system (lakh, crore) — a payslip is not a payslip
// without it, and it is the line a bank or a landlord reads first.
const SLIP_ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const SLIP_TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function slipTwo(n) {
  if (n < 20) return SLIP_ONES[n];
  return (SLIP_TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + SLIP_ONES[n % 10] : '')).trim();
}
function slipWords(num) {
  num = Math.round(Number(num) || 0);
  if (num === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(num / 10000000); num %= 10000000;
  const lakh = Math.floor(num / 100000); num %= 100000;
  const thousand = Math.floor(num / 1000); num %= 1000;
  const hundred = Math.floor(num / 100); num %= 100;
  if (crore) parts.push(slipTwo(crore) + ' Crore');
  if (lakh) parts.push(slipTwo(lakh) + ' Lakh');
  if (thousand) parts.push(slipTwo(thousand) + ' Thousand');
  if (hundred) parts.push(SLIP_ONES[hundred] + ' Hundred');
  if (num) parts.push(slipTwo(num));
  return parts.join(' ');
}
function slipAmountInWords(amount) {
  const whole = Math.floor(Math.abs(amount));
  const paise = Math.round((Math.abs(amount) - whole) * 100);
  let s = 'Rupees ' + slipWords(whole);
  if (paise) s += ' and ' + slipTwo(paise) + ' Paise';
  return s + ' Only';
}

const slipRs = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SLIP_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const SLIP_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2026-11-29" -> "29 Nov 2026". Built from the string, never through
// new Date(): parsing a bare date in the browser's zone can move it by a day,
// which salary.js's own salDay() already works around for the same reason.
function slipDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return String(iso || '—');
  return `${Number(m[3])} ${SLIP_MONTHS_SHORT[Number(m[2]) - 1] || m[2]} ${m[1]}`;
}

// Build and print. Reads SAL_LAST, so Calculate has to have been pressed.
function salPrintSlip() {
  const r = SAL_LAST;
  if (!r) return showToast('Calculate a salary first', 'error');

  const rate = r.perDayRate;
  const halfRate = rate * (r.halfDay.rate || 0.5);
  const ym = /^(\d{4})-(\d{2})$/.exec(r.month);
  const monthName = ym ? `${SLIP_MONTHS[Number(ym[2]) - 1]} ${ym[1]}` : r.month;
  const monthShort = ym ? `${SLIP_MONTHS_SHORT[Number(ym[2]) - 1]} ${ym[1]}` : r.month;
  const today = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

  // ── Additional working, date-wise, with the policy spelt out per row ────
  // A date that earned nothing is still listed (kind 'none'), so a person who
  // worked two hours can see it was read and why it paid nothing, rather than
  // the date silently disappearing.
  const owRows = (r.extraWorking.days || []).map(d => {
    const policy = d.kind === 'none' ? 'Under 3 hours — no extra pay'
      : d.kind === 'half' ? `3–6 hours — half day (0.5 × ₹${slipRs(rate)})`
      : `Above 6 hours — full day (1 × ₹${slipRs(rate)})`;
    return `<tr><td>${slipDate(d.date)}</td><td>${salEsc(d.hours)}</td><td>${policy}</td>
      <td class="num">₹${slipRs(d.amount)}</td></tr>`;
  });

  // ── Attendance adjustments summary (WFH / full-day leave / half-day) ────
  // Each row only when there is something to report, never a zero row kept
  // just to fill the table.
  const attnRows = [];
  if (r.wfh.total) attnRows.push(`<tr>
      <td>Work from Home (WFH)</td>
      <td class="center">${r.wfh.total} day${r.wfh.total === 1 ? '' : 's'}</td>
      <td class="center">${r.wfh.allowed} day${r.wfh.allowed === 1 ? '' : 's'}</td>
      <td class="center">${r.wfh.excess ? `${r.wfh.excess} × half day` : '—'}</td>
      <td class="num">${r.wfh.deduction ? '−₹' + slipRs(r.wfh.deduction) : '—'}</td></tr>`);
  if (r.leave.total) attnRows.push(`<tr>
      <td>Full-Day Leave</td>
      <td class="center">${r.leave.total} day${r.leave.total === 1 ? '' : 's'}</td>
      <td class="center">${r.leave.paid} day${r.leave.paid === 1 ? '' : 's'} (paid)</td>
      <td class="center">${r.leave.unpaid ? `${r.leave.unpaid} × full day` : '—'}</td>
      <td class="num">${r.leave.deduction ? '−₹' + slipRs(r.leave.deduction) : '—'}</td></tr>`);
  if (r.halfDay.total) attnRows.push(`<tr>
      <td>Half-Day Leave</td>
      <td class="center">${r.halfDay.total} day${r.halfDay.total === 1 ? '' : 's'}</td>
      <td class="center">0 days</td>
      <td class="center">${r.halfDay.total} × half day</td>
      <td class="num">${r.halfDay.deduction ? '−₹' + slipRs(r.halfDay.deduction) : '—'}</td></tr>`);

  // ── Earnings and deductions ──────────────────────────────────────────
  // Extra Pay / Advance are not part of the Salary Calculator's own math at
  // all -- they are a Payroll Register concept (prExtraFor, payroll.js),
  // layered on here exactly the way the Register's own prCtc() layers them
  // onto its earned/payable total, so the slip matches what the Register
  // would show for the same person and month.
  const reg = r.registerExtra || { amount: 0, reason: '', advance: 0, advanceGiven: 0, balance: 0 };

  const earnings = [
    ['Fixed Monthly Salary', '', r.monthlySalary],
    r.extraWorking.amount && ['Additional Work Earnings',
      `(${r.extraWorking.totalDayValue} × ₹${slipRs(rate)})`, r.extraWorking.amount],
    r.leave.bonus && ['Unused Paid Leave Bonus', `(1 × ₹${slipRs(rate)})`, r.leave.bonus],
    reg.amount && ['Extra Pay', reg.reason || 'No reason recorded on the Payroll Register', reg.amount],
    // Paid out through this same payslip, the month it is given -- not a
    // separate cash handover -- so it is summed into Gross Earnings like any
    // other earning, not just a footnote below.
    reg.advanceGiven && ['Advance Given', reg.advanceReason || 'No reason recorded on the Payroll Register', reg.advanceGiven],
  ].filter(Boolean);

  const deductions = [
    r.leave.deduction && ['Unpaid Full-Day Leave',
      `(${r.leave.unpaid} × ₹${slipRs(rate)})`, r.leave.deduction],
    r.wfh.deduction && ['WFH Salary Adjustment',
      `(${r.wfh.excess} × ₹${slipRs(halfRate)})`, r.wfh.deduction],
    r.halfDay.deduction && ['Half-Day Leave Deduction',
      `(${r.halfDay.total} × ₹${slipRs(halfRate)})`, r.halfDay.deduction],
    reg.advance && ['Advance EMI', reg.advanceReason || 'No reason recorded on the Payroll Register', reg.advance],
  ].filter(Boolean);

  const sum = rows => rows.reduce((s, x) => s + x[2], 0);
  const grossEarnings = sum(earnings), totalDeductions = sum(deductions);
  const netPayable = (typeof salNetWithExtra === 'function') ? salNetWithExtra(r) : r.netSalary;
  const moneyRow = ([label, note, amt]) => `<tr${label === 'Fixed Monthly Salary' ? ' class="bold-row"' : ''}>
      <td>${label}${note ? `<span class="detail">${note}</span>` : ''}</td>
      <td class="num">${slipRs(amt)}</td></tr>`;

  const needsAnswer = (r.ignored || []).filter(i => i.needsAnswer).length;
  const extraNoReason = reg.amount > 0 && !reg.reason;
  const advanceNoReason = reg.advanceGiven > 0 && !reg.advanceReason;

  document.getElementById('salSlip').innerHTML = `
    <main class="slip">

      <header>
        <div class="brand">
          <img class="brand-logo" src="${SLIP_COMPANY.logo}" alt="e-Marketing">
          <strong>${SLIP_COMPANY.unit}</strong>
          <div class="address">
            ${SLIP_COMPANY.address}<br>
            Phone ${SLIP_COMPANY.phone} · ${SLIP_COMPANY.email} · ${SLIP_COMPANY.web}
          </div>
        </div>
        <div class="period">
          <h2>SALARY SLIP</h2>
          For the month of <strong>${monthName}</strong>
        </div>
      </header>

      <section>
        <h3>EMPLOYEE DETAILS</h3>
        <table class="employee">
          <tr>
            <th>Employee Name</th><td>${salEsc(r.employee.name)}</td>
            <th>Employee ID</th><td>${r.employee.id}</td>
          </tr>
          <tr>
            <th>Department</th><td>${r.employee.department ? salEsc(r.employee.department) : '—'}</td>
            <th>Date of Joining</th><td>${r.employee.joiningDate ? slipDate(r.employee.joiningDate) : '—'}</td>
          </tr>
          <tr>
            <th>Salary Period</th>
            <td colspan="3">1 ${monthShort} – ${r.totalDays} ${monthShort}</td>
          </tr>
        </table>
      </section>

      <section>
        <h3>SALARY BASIS</h3>
        <table class="basis">
          <tr>
            <th>Fixed Monthly Salary</th><th>Calendar Days in Month</th><th>Per-Day Rate</th>
          </tr>
          <tr class="value">
            <td>₹${slipRs(r.monthlySalary)}</td><td>${r.totalDays}</td><td>₹${slipRs(rate)}</td>
          </tr>
          <tr><td colspan="3" class="center note">
            Daily rate = ₹${slipRs(r.monthlySalary)} ÷ ${r.totalDays} days = ₹${slipRs(rate)}
            &nbsp;|&nbsp; Half-day rate = ₹${slipRs(halfRate)}
          </td></tr>
        </table>
      </section>

      ${owRows.length ? `
      <section>
        <h3>ADDITIONAL WORKING (DATE-WISE)</h3>
        <table>
          <colgroup><col style="width:20%"><col style="width:15%"><col style="width:47%"><col style="width:18%"></colgroup>
          <tr><th>Date</th><th>Duration</th><th>Policy / Calculation</th><th class="num">Earnings</th></tr>
          ${owRows.join('')}
          <tr class="total"><td colspan="3">Total Additional Working</td><td class="num">₹${slipRs(r.extraWorking.amount)}</td></tr>
        </table>
      </section>` : ''}

      ${attnRows.length ? `
      <section>
        <h3>ATTENDANCE ADJUSTMENTS (SUMMARY)</h3>
        <table>
          <colgroup><col style="width:30%"><col style="width:13%"><col style="width:16%"><col style="width:22%"><col style="width:19%"></colgroup>
          <tr><th>Category</th><th class="center">Taken</th><th class="center">Paid</th><th class="center">Deductable</th><th class="num">Amount (₹)</th></tr>
          ${attnRows.join('')}
          <tr><td colspan="5" class="note">
            One paid leave per month is free. One WFH day per month is free. Each additional WFH day is charged at half a day.
          </td></tr>
        </table>
      </section>` : ''}

      <div class="split">
        <section>
          <h3>EARNINGS</h3>
          <table>
            <colgroup><col style="width:63%"><col style="width:37%"></colgroup>
            <tr><th>Particulars</th><th class="num">Amount (₹)</th></tr>
            ${earnings.map(moneyRow).join('')}
            <tr class="total"><td>Gross Earnings</td><td class="num">₹${slipRs(grossEarnings)}</td></tr>
          </table>
        </section>
        <section>
          <h3>DEDUCTIONS</h3>
          <table>
            <colgroup><col style="width:63%"><col style="width:37%"></colgroup>
            <tr><th>Particulars</th><th class="num">Amount (₹)</th></tr>
            ${deductions.length ? deductions.map(moneyRow).join('') : '<tr><td class="note">No deductions this month</td><td class="num">—</td></tr>'}
            <tr class="total"><td>Total Deductions</td><td class="num">₹${slipRs(totalDeductions)}</td></tr>
          </table>
        </section>
      </div>

      <div class="net">
        <div class="net-main">
          <span>NET SALARY PAYABLE</span>
          <span>₹${slipRs(netPayable)}</span>
        </div>
        <div class="words"><strong>Amount in Words:</strong> ${slipAmountInWords(netPayable)}.</div>
      </div>

      ${reg.balance ? `<div class="note">Outstanding advance balance after this month: ₹${slipRs(reg.balance)}.</div>` : ''}
      ${needsAnswer ? `<div class="note warn">Note: ${needsAnswer} record(s) for this month could not be read and are not included above.</div>` : ''}
      ${extraNoReason ? `<div class="note warn">Note: ₹${slipRs(reg.amount)} of extra pay above has no reason recorded on the Payroll Register.</div>` : ''}
      ${advanceNoReason ? `<div class="note warn">Note: ₹${slipRs(reg.advanceGiven)} of advance given above has no reason recorded on the Payroll Register.</div>` : ''}

      <footer>
        <div>
          <strong>Date of Issue:</strong> ${today}<br>
          <em>This is a computer-generated salary slip and does not require a signature.</em>
        </div>
        <div class="sign">
          <div class="sign-line"><strong>For ${SLIP_COMPANY.name}</strong><br> ${SLIP_COMPANY.unit}</div>
        </div>
      </footer>

    </main>`;

  // The print dialog is the download: every desktop browser offers "Save as
  // PDF" as a destination there, and phones offer it under Print.
  //
  // The logo is a fresh <img> every time (innerHTML was just replaced), so on
  // a slow first load window.print() used to fire before the browser had
  // painted it -- the PDF came out logo-less and the user had to click
  // Download twice (the second time the image was already cached). Wait for
  // it to actually load before opening the print dialog; `complete` covers
  // the case where it was already cached and `load` never fires again.
  const logoImg = document.querySelector('#salSlip .brand-logo');
  if (logoImg && !logoImg.complete) {
    logoImg.addEventListener('load', () => window.print(), { once: true });
    logoImg.addEventListener('error', () => window.print(), { once: true });
  } else {
    window.print();
  }
}
