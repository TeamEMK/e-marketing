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
// ══════════════════════════════════════════════════════

const SLIP_COMPANY = {
  name: 'e-Marketing.io (A Unit of Jai Marketing)',
  address: '8/10, Shaheed Amit Bhardwaj Marg, Sector 8,<br>Malviya Nagar, Jaipur, Rajasthan – 307017 (India)',
  phone: '+91-9602694444',
  email: 'abhishek@e-marketing.io',
  web: 'www.e-marketing.io',
  logo: '/emarketing-logo.png',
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

const slipRs = n => '₹' + Number(n || 0).toLocaleString('en-IN',
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Build and print. Reads SAL_LAST, so Calculate has to have been pressed.
function salPrintSlip() {
  const r = SAL_LAST;
  if (!r) return showToast('Calculate a salary first', 'error');

  const d = r.perDayRate;
  // Earnings and deductions, each already in the result. A line with nothing
  // in it is left out rather than printed as a zero: a slip is read by the
  // person it belongs to, and empty rows invite questions that have no answer.
  const earnings = [
    ['Basic salary', `${r.totalDays} days`, r.monthlySalary],
    r.extraWorking.amount && ['Extra working', `${r.extraWorking.totalDayValue} day(s) over ${r.extraWorking.days.filter(x => x.dayValue).length} date(s)`, r.extraWorking.amount],
    r.leave.bonus && ['Unused paid leave', `${r.leave.unusedPaidLeaves} day(s)`, r.leave.bonus],
  ].filter(Boolean);

  const deductions = [
    r.leave.deduction && ['Unpaid leave', `${r.leave.unpaid} day(s) of ${r.leave.total}`, r.leave.deduction],
    r.halfDay.deduction && ['Half day leave', `${r.halfDay.total} half day(s)`, r.halfDay.deduction],
    r.wfh.deduction && ['Work from home', `${r.wfh.excess} day(s) beyond the ${r.wfh.allowed} free`, r.wfh.deduction],
  ].filter(Boolean);

  const sum = rows => rows.reduce((s, x) => s + x[2], 0);
  const grossEarnings = sum(earnings), totalDeductions = sum(deductions);

  const row = ([label, note, amt]) => `<tr>
      <td>${label}${note ? `<span class="n">${note}</span>` : ''}</td>
      <td class="a">${slipRs(amt)}</td></tr>`;
  const blanks = n => '<tr class="pad"><td></td><td></td></tr>'.repeat(Math.max(0, n));
  const pad = Math.max(earnings.length, deductions.length);

  const M = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const ym = /^(\d{4})-(\d{2})$/.exec(r.month);
  const monthName = ym ? `${M[Number(ym[2]) - 1]} ${ym[1]}` : r.month;
  const today = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

  document.getElementById('salSlip').innerHTML = `
    <div class="slip-page">
      <table class="slip-hdr"><tr>
        <td class="logo"><img src="${SLIP_COMPANY.logo}" alt=""></td>
        <td class="co">
          <strong>${SLIP_COMPANY.name}</strong><br>
          ${SLIP_COMPANY.address}<br>
          Phone: ${SLIP_COMPANY.phone} &nbsp;·&nbsp; ${SLIP_COMPANY.email}<br>
          ${SLIP_COMPANY.web}
        </td>
      </tr></table>

      <h1>Salary Slip</h1>
      <div class="period">For the month of ${monthName}</div>

      <table class="slip-meta">
        <tr><th>Employee name</th><td>${salEsc(r.employee.name)}</td>
            <th>Employee ID</th><td>${r.employee.id}</td></tr>
        <tr><th>Days in month</th><td>${r.totalDays}</td>
            <th>Per day rate</th><td>${slipRs(d)}</td></tr>
      </table>

      <table class="slip-main">
        <thead><tr><th>Earnings</th><th class="a">Amount</th></tr></thead>
        <tbody>${earnings.map(row).join('')}${blanks(pad - earnings.length)}</tbody>
        <tfoot><tr><td>Gross earnings</td><td class="a">${slipRs(grossEarnings)}</td></tr></tfoot>
      </table>

      <table class="slip-main">
        <thead><tr><th>Deductions</th><th class="a">Amount</th></tr></thead>
        <tbody>${deductions.length ? deductions.map(row).join('') : '<tr><td class="none">No deductions this month</td><td class="a">—</td></tr>'}${blanks(pad - Math.max(1, deductions.length))}</tbody>
        <tfoot><tr><td>Total deductions</td><td class="a">${slipRs(totalDeductions)}</td></tr></tfoot>
      </table>

      <table class="slip-net">
        <tr><td>Net salary payable</td><td class="a">${slipRs(r.netSalary)}</td></tr>
        <tr class="words"><td colspan="2">${slipAmountInWords(r.netSalary)}</td></tr>
      </table>

      ${(r.ignored || []).filter(i => i.needsAnswer).length
        ? `<div class="slip-note">Note: ${(r.ignored || []).filter(i => i.needsAnswer).length} record(s) for this month could not be read and are not included.</div>` : ''}

      <div class="slip-foot">
        <div>Generated on ${today}</div>
        <div>This is a computer-generated salary slip and does not require a signature.</div>
      </div>
    </div>`;

  // The print dialog is the download: every desktop browser offers "Save as
  // PDF" as a destination there, and phones offer it under Print.
  window.print();
}
